// agent-guest-only.js - COMPLETE UPDATED VERSION
// Object sensor DISABLED for immediate functionality
// Module ID HARDCODED to 9
// ✅ IMMEDIATE RESTART: guestStart during end/reset is queued and runs right after reset
// ✅ Single-flight reset, early session_ended, capability reporting to backend
const mqtt = require('mqtt');
const axios = require('axios');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');

// ============================================
// LOAD MACHINE CONFIG
// ============================================
const machineConfigPath = path.join('C:\\Users\\YY', 'machine-config.json');

if (!fs.existsSync(machineConfigPath)) {
  console.error(`❌ Config file not found: ${machineConfigPath}`);
  console.error('Please create machine-config.json with: { "deviceId": "RVM-XXXX" }');
  process.exit(1);
}

const machineConfig = JSON.parse(fs.readFileSync(machineConfigPath, 'utf8'));
const DEVICE_ID = machineConfig.deviceId;

if (!DEVICE_ID) {
  console.error('❌ deviceId not found in machine-config.json');
  process.exit(1);
}

console.log(`✅ Device ID loaded: ${DEVICE_ID}`);

// ============================================
// CONFIGURATION
// ============================================
const CONFIG = {
  device: {
    id: DEVICE_ID
  },
  
  backend: {
    url: 'https://app.rebit-japan.com/',
    timeout: 8000
  },
  
  local: {
    baseUrl: 'http://localhost:8081',
    wsUrl: 'ws://localhost:8081/websocket/qazwsx1234',
    timeout: 8000
  },
  
  mqtt: {
    brokerUrl: 'mqtts://app.rebit-japan.com:8883',
    username: 'mqttproduser',
    password: '2o25@pR0Du$3rW8tl',
    caFile: 'C:\\Users\\YY\\RebitMqtt\\certs/app.rebit-japan.com.ca-bundle',
    topics: {
      commands: `rvm/${DEVICE_ID}/commands`,
      autoControl: `rvm/${DEVICE_ID}/control/auto`,
      cycleComplete: `rvm/${DEVICE_ID}/cycle/complete`,
      aiResult: `rvm/${DEVICE_ID}/ai/result`,
      weightResult: `rvm/${DEVICE_ID}/weight/result`,
      status: `rvm/${DEVICE_ID}/status`,
      screenState: `rvm/${DEVICE_ID}/screen/state`,
      guestStart: `rvm/${DEVICE_ID}/guest/start`,
      binStatus: `rvm/${DEVICE_ID}/bin/status`
    }
  },
  
  motors: {
    belt: {
      toWeight: { motorId: "02", type: "02" },
      toStepper: { motorId: "02", type: "03" },
      reverse: { motorId: "02", type: "01" },
      stop: { motorId: "02", type: "00" }
    },
    compactor: {
      start: { motorId: "04", type: "01" },
      stop: { motorId: "04", type: "00" }
    },
    // ✅ one-time can compressor activation, sent once after WebSocket connects
    canCompressor: {
      activate: { motorId: "06", type: "03" }
    },
    stepper: {
      moduleId: '09',
      positions: { home: '01', metalCan: '02', plasticBottle: '03' }
    }
  },
  
  detection: {
    METAL_CAN: 0.85,
    PLASTIC_BOTTLE: 0.85,
    GLASS: 0.85,
    retryDelay: 1500,
    maxRetries: 2,
    hasObjectSensor: false,
    minValidWeight: 2,
    minConfidenceRetry: 0.50,
    positionBeforePhoto: true,
    sensorCheckInterval: 500,
    sensorCheckTimeout: 10000,
    sensorDebounce: 200
  },

  timing: {
    beltToWeight: 1800,
    beltToStepper: 1800,
    beltReverse: 3500,
    stepperRotate: 1500,
    stepperReset: 2200,
    compactorIdleStop: 5000,
    positionSettle: 100,
    gateOperation: 600,
    autoPhotoDelay: 2500,
    sessionTimeout: 300000,
    sessionMaxDuration: 600000,
    weightDelay: 600,
    photoDelay: 300,
    calibrationDelay: 800,
    commandDelay: 100,
    resetHomeDelay: 1000,
    itemDropDelay: 300,
    photoPositionDelay: 100,
    resetCycleWaitMax: 15000,      // ✅ max wait for in-flight cycle during reset
    pendingStartMaxAge: 30000      // ✅ drop queued guestStart older than this
  },
  
  heartbeat: {
    interval: 30,
    stateCheckInterval: 30
  },
  
  weight: {
    coefficients: { 1: 988, 2: 942, 3: 942, 4: 942 }
  }
};

// ============================================
// HARDCODED MODULE ID
// ============================================
const HARDCODED_MODULE_ID = '09';

// ✅ Capabilities reported to backend (backend skips waiting if supported)
const AGENT_FEATURES = {
  supportsQueuedStart: true,
  agentVersion: 'guest-2026.11.03'
};

// ============================================
// STATE MANAGEMENT
// ============================================
const state = {
  moduleId: HARDCODED_MODULE_ID,
  aiResult: null,
  weight: null,
  autoCycleEnabled: false,
  cycleInProgress: false,
  calibrationAttempts: 0,
  ws: null,
  isReady: false,
  
  sessionId: null,
  sessionCode: null,
  isGuestSession: false,
  itemsProcessed: 0,
  sessionStartTime: null,
  lastActivityTime: null,
  sessionTimeoutTimer: null,
  maxDurationTimer: null,
  
  compactorRunning: false,
  compactorTimer: null,
  compactorIdleTimer: null,
  lastItemTime: null,
  
  gateOpen: false,
  
  autoPhotoTimer: null,
  detectionRetries: 0,
  awaitingDetection: false,
  resetting: false,
  itemAlreadyPositioned: false,

  canCompressorActivated: false,

  // ✅ session-transition guards
  resetPromise: null,
  pendingGuestStart: null,
  sessionEndNotified: false,
  
  binStatus: {
    plastic: false,
    metal: false,
    right: false,
    glass: false
  },
  
  lastCycleTime: null,
  averageCycleTime: null,
  cycleCount: 0,
  sessionCount: 0,
  
  detectionStats: {
    totalAttempts: 0,
    firstTimeSuccess: 0,
    secondTimeSuccess: 0,
    thirdTimeSuccess: 0,
    failures: 0,
    averageRetries: 0,
    lastSuccessfulTiming: null,
    positioningHelped: 0
  }
};

// ============================================
// UTILITY FUNCTIONS
// ============================================
const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));

function log(message, level = 'info') {
  const timestamp = new Date().toISOString();
  const prefix = {
    'info': 'ℹ️',
    'success': '✅',
    'error': '❌',
    'warning': '⚠️',
    'debug': '🔍',
    'perf': '⚡',
    'crusher': '🔨',
    'camera': '📸',
    'detection': '🎯'
  }[level] || 'ℹ️';
  
  console.log(`[${timestamp}] ${prefix} ${message}`);
}

function trackCycleTime(startTime) {
  const cycleTime = Date.now() - startTime;
  state.lastCycleTime = cycleTime;
  state.cycleCount++;
  
  if (state.averageCycleTime === null) {
    state.averageCycleTime = cycleTime;
  } else {
    state.averageCycleTime = (state.averageCycleTime * (state.cycleCount - 1) + cycleTime) / state.cycleCount;
  }
}

function trackDetectionAttempt(success, retryCount) {
  state.detectionStats.totalAttempts++;
  
  if (success) {
    if (retryCount === 0) {
      state.detectionStats.firstTimeSuccess++;
    } else if (retryCount === 1) {
      state.detectionStats.secondTimeSuccess++;
    } else if (retryCount === 2) {
      state.detectionStats.thirdTimeSuccess++;
    }
    
    state.detectionStats.lastSuccessfulTiming = {
      retries: retryCount,
      timestamp: new Date().toISOString()
    };
  } else {
    state.detectionStats.failures++;
  }
  
  const totalRetries = 
    (state.detectionStats.secondTimeSuccess * 1) + 
    (state.detectionStats.thirdTimeSuccess * 2);
  const successfulAttempts = 
    state.detectionStats.firstTimeSuccess + 
    state.detectionStats.secondTimeSuccess + 
    state.detectionStats.thirdTimeSuccess;
  
  if (successfulAttempts > 0) {
    state.detectionStats.averageRetries = totalRetries / successfulAttempts;
  }
  
  if (state.detectionStats.totalAttempts % 10 === 0) {
    logDetectionStats();
  }
}

function logDetectionStats() {
  const stats = state.detectionStats;
  const total = stats.firstTimeSuccess + stats.secondTimeSuccess + stats.thirdTimeSuccess + stats.failures;
  
  if (total === 0) return;
  
  const firstTimeRate = ((stats.firstTimeSuccess / total) * 100).toFixed(1);
  
  log(`📊 Detection: ${stats.totalAttempts} total | ${firstTimeRate}% first-time | Avg retries: ${stats.averageRetries.toFixed(2)}`, 'detection');
}

// ============================================
// CONTINUOUS COMPACTOR MANAGEMENT
// ============================================

async function startContinuousCompactor() {
  if (state.compactorIdleTimer) {
    clearTimeout(state.compactorIdleTimer);
    state.compactorIdleTimer = null;
  }
  
  if (state.compactorRunning) {
    resetCompactorIdleTimer();
    return;
  }
  
  try {
    await executeCommand('customMotor', CONFIG.motors.compactor.start);
    state.compactorRunning = true;
    state.lastItemTime = Date.now();
    log('🔨 Compactor started', 'crusher');
    
    resetCompactorIdleTimer();
    
  } catch (error) {
    log(`❌ Failed to start compactor: ${error.message}`, 'error');
    state.compactorRunning = false;
    throw error;
  }
}

function resetCompactorIdleTimer() {
  if (state.compactorIdleTimer) {
    clearTimeout(state.compactorIdleTimer);
  }
  
  state.lastItemTime = Date.now();
  
  state.compactorIdleTimer = setTimeout(async () => {
    if (state.compactorRunning && state.autoCycleEnabled) {
      log('🔨 No items detected - stopping compactor (idle)', 'crusher');
      await stopCompactor();
    }
  }, CONFIG.timing.compactorIdleStop);
}

async function stopCompactor() {
  if (!state.compactorRunning) {
    return;
  }
  
  try {
    await executeCommand('customMotor', CONFIG.motors.compactor.stop);
    log('🔨 Compactor stopped', 'crusher');
  } catch (error) {
    log(`Compactor stop error: ${error.message}`, 'error');
  }
  
  state.compactorRunning = false;
  
  if (state.compactorTimer) {
    clearTimeout(state.compactorTimer);
    state.compactorTimer = null;
  }
  
  if (state.compactorIdleTimer) {
    clearTimeout(state.compactorIdleTimer);
    state.compactorIdleTimer = null;
  }
}

// ============================================
// ONE-TIME CAN COMPRESSOR ACTIVATION
// ============================================
async function activateCanCompressorOnce() {
  if (state.canCompressorActivated) {
    return;
  }

  try {
    await executeCommand('customMotor', CONFIG.motors.canCompressor.activate);
    state.canCompressorActivated = true;
    log('🔨 Can compressor activated (one-time)', 'crusher');
  } catch (error) {
    log(`❌ Can compressor activation failed: ${error.message}`, 'error');
  }
}

// ============================================
// PHOTO DETECTION WITH POSITIONING (NO SENSOR)
// ============================================

async function scheduleNextPhotoWithPositioning() {
  if (state.autoPhotoTimer) {
    clearTimeout(state.autoPhotoTimer);
  }
  
  state.autoPhotoTimer = setTimeout(async () => {
    if (state.autoCycleEnabled && !state.cycleInProgress && !state.awaitingDetection) {
      
      try {
        await executeCommand('customMotor', CONFIG.motors.belt.stop);
        await delay(CONFIG.timing.positionSettle);
      } catch (error) {
        log(`Belt pre-stop error: ${error.message}`, 'error');
      }
      
      log('🔍 Checking weight for item presence...', 'info');
      
      try {
        await executeCommand('getWeight');
        await delay(CONFIG.timing.weightDelay);
        
        if (!state.weight || state.weight.weight < CONFIG.detection.minValidWeight) {
          log(`⚖️ No item detected (weight: ${state.weight ? state.weight.weight + 'g' : 'null'}) - waiting...`, 'debug');
          state.weight = null;
          
          if (state.autoCycleEnabled) {
            await scheduleNextPhotoWithPositioning();
          }
          return;
        }
        
        log(`✅ Item detected (${state.weight.weight}g) - proceeding to position`, 'success');
        
        state.weight = null;
        
      } catch (error) {
        log(`Weight check error: ${error.message}`, 'error');
        
        if (state.autoCycleEnabled) {
          await scheduleNextPhotoWithPositioning();
        }
        return;
      }
      
      // ✅ Session may have ended while weighing
      if (!state.autoCycleEnabled) return;
      
      state.awaitingDetection = true;
      state.itemAlreadyPositioned = false;
      
      try {
        if (CONFIG.detection.positionBeforePhoto) {
          log('🔄 [STEP 1] Moving belt to camera position...', 'info');
          
          const beltStartTime = Date.now();
          await executeCommand('customMotor', CONFIG.motors.belt.toWeight);
          await delay(CONFIG.timing.beltToWeight);
          
          log(`🛑 [STEP 2] Stopping belt (ran for ${Date.now() - beltStartTime}ms)...`, 'info');
          await executeCommand('customMotor', CONFIG.motors.belt.stop);
          
          await delay(CONFIG.timing.positionSettle);
          
          state.itemAlreadyPositioned = true;
          log('✅ [STEP 3] Item positioned at camera - ready for photo', 'camera');
        }
        
        log('📸 [STEP 4] Taking photo...', 'camera');
        await executeCommand('takePhoto');
        log('📸 Photo command sent - waiting for AI result...', 'camera');
        
      } catch (error) {
        log(`❌ Photo positioning error: ${error.message}`, 'error');
        state.awaitingDetection = false;
        state.itemAlreadyPositioned = false;
        state.weight = null;
        
        try {
          await executeCommand('customMotor', CONFIG.motors.belt.stop);
          log('🛑 Belt stopped after error', 'warning');
        } catch (stopError) {
          log(`Belt stop after error failed: ${stopError.message}`, 'error');
        }
        
        if (state.autoCycleEnabled) {
          await scheduleNextPhotoWithPositioning();
        }
      }
    }
  }, 500);
}

// ============================================
// HEALTH CHECKS
// ============================================

function checkSystemHealth() {
  const status = state.resetting ? 'RESETTING' : (state.autoCycleEnabled ? 'ACTIVE' : 'IDLE');
  const compactor = state.compactorRunning ? 'ON' : 'OFF';
  log(`💓 System: ${status} | Compactor: ${compactor}`, 'info');
}

// ============================================
// MQTT HEARTBEAT
// ============================================
const heartbeat = {
  interval: null,
  stateCheckInterval: null,
  timeout: CONFIG.heartbeat.interval,
  
  start() {
    if (this.interval) {
      clearInterval(this.interval);
    }
    
    this.interval = setInterval(async () => {
      await this.beat();
    }, this.timeout * 1000);
    
    if (this.stateCheckInterval) {
      clearInterval(this.stateCheckInterval);
    }
    
    this.stateCheckInterval = setInterval(() => {
      checkSystemHealth();
    }, CONFIG.heartbeat.stateCheckInterval * 1000);
  },
  
  stop() {
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = null;
    }
    
    if (this.stateCheckInterval) {
      clearInterval(this.stateCheckInterval);
      this.stateCheckInterval = null;
    }
  },
  
  async beat() {
    const timestamp = new Date().toISOString();
    
    if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
      connectWebSocket();
    }
    
    mqttClient.publish(CONFIG.mqtt.topics.status, JSON.stringify({
      deviceId: CONFIG.device.id,
      status: state.isReady ? 'ready' : 'initializing',
      event: 'heartbeat',
      moduleId: state.moduleId,
      isReady: state.isReady,
      resetting: state.resetting || !!state.resetPromise,
      autoCycleEnabled: state.autoCycleEnabled,
      compactorRunning: state.compactorRunning,
      lastCycleTime: state.lastCycleTime,
      detectionStats: state.detectionStats,
      mode: 'guest_only',
      sensorEnabled: false,
      ...AGENT_FEATURES,
      timestamp
    }));
    
    const sessionStatus = state.resetting ? 'RESETTING' : (state.autoCycleEnabled ? 'ACTIVE' : 'IDLE');
    const compactorStatus = state.compactorRunning ? '🔨' : '⚪';
    
    console.log(`💓 ${state.moduleId} | ${sessionStatus} | ${compactorStatus}`);
  }
};

// ============================================
// DIAGNOSTICS
// ============================================
function runDiagnostics() {
  console.log('\n' + '='.repeat(60));
  console.log('🔬 SYSTEM DIAGNOSTICS - GUEST MODE');
  console.log('='.repeat(60));
  
  console.log('\n👁️ Object Detection:');
  console.log(`   Sensor enabled: ❌ NO (DISABLED)`);
  console.log(`   Position before photo: ${CONFIG.detection.positionBeforePhoto ? '✅ ENABLED' : '❌ DISABLED'}`);
  console.log(`   Item positioned: ${state.itemAlreadyPositioned ? '✅ YES' : '❌ NO'}`);
  
  console.log('\n🔨 Compactor:');
  console.log(`   Running: ${state.compactorRunning ? '✅ YES' : '❌ NO'}`);
  console.log(`   Last item: ${state.lastItemTime ? Math.round((Date.now() - state.lastItemTime)/1000) + 's ago' : 'N/A'}`);
  console.log(`   Idle timer: ${state.compactorIdleTimer ? '⏰ ACTIVE' : '❌ NONE'}`);
  console.log(`   Can compressor activated: ${state.canCompressorActivated ? '✅ YES' : '❌ NO'}`);
  
  console.log('\n🗑️ Bin Status:');
  console.log(`   Plastic (Left): ${state.binStatus.plastic ? '❌ FULL' : '✅ OK'}`);
  console.log(`   Metal (Middle): ${state.binStatus.metal ? '❌ FULL' : '✅ OK'}`);
  console.log(`   Right Bin: ${state.binStatus.right ? '❌ FULL' : '✅ OK'}`);
  console.log(`   Glass: ${state.binStatus.glass ? '❌ FULL' : '✅ OK'}`);
  
  console.log('\n🎯 System:');
  console.log(`   deviceId: ${CONFIG.device.id}`);
  console.log(`   agentVersion: ${AGENT_FEATURES.agentVersion}`);
  console.log(`   moduleId: ${state.moduleId} (HARDCODED)`);
  console.log(`   isReady: ${state.isReady}`);
  console.log(`   autoCycle: ${state.autoCycleEnabled}`);
  console.log(`   resetting: ${state.resetting}`);
  console.log(`   resetInFlight: ${state.resetPromise ? 'YES' : 'NO'}`);
  console.log(`   pendingGuestStart: ${state.pendingGuestStart ? state.pendingGuestStart.sessionCode : 'NONE'}`);
  console.log(`   cycleInProgress: ${state.cycleInProgress}`);
  console.log(`   guestSession: ${state.isGuestSession}`);
  console.log(`   sessionCode: ${state.sessionCode || 'NONE'}`);
  
  console.log('\n' + '='.repeat(60) + '\n');
  
  logDetectionStats();
}

// ============================================
// MATERIAL TYPE DETECTION
// ============================================
function determineMaterialType(aiData) {
  const className = (aiData.className || '').toLowerCase().trim();
  const probability = aiData.probability || 0;
  
  let materialType = 'UNKNOWN';
  let threshold = 1.0;
  let hasStrongKeyword = false;
  let detectionFormat = 'unknown';
  
  if (className === '0-pet' || className.startsWith('0-pet')) {
    materialType = 'PLASTIC_BOTTLE';
    threshold = CONFIG.detection.PLASTIC_BOTTLE;
    hasStrongKeyword = true;
    detectionFormat = 'new_standard';
  } 
  else if (className === '1-can' || className.startsWith('1-can')) {
    materialType = 'METAL_CAN';
    threshold = CONFIG.detection.METAL_CAN;
    hasStrongKeyword = true;
    detectionFormat = 'new_standard';
  }
  else if (/^0[-_\s]*(pet|plastic|bottle)/i.test(className)) {
    materialType = 'PLASTIC_BOTTLE';
    threshold = CONFIG.detection.PLASTIC_BOTTLE;
    hasStrongKeyword = true;
    detectionFormat = 'variant_format';
  }
  else if (/^1[-_\s]*(can|metal|aluminum)/i.test(className)) {
    materialType = 'METAL_CAN';
    threshold = CONFIG.detection.METAL_CAN;
    hasStrongKeyword = true;
    detectionFormat = 'variant_format';
  }
  else if (className.includes('易拉罐') || className.includes('铝')) {
    materialType = 'METAL_CAN';
    threshold = CONFIG.detection.METAL_CAN;
    hasStrongKeyword = true;
    detectionFormat = 'legacy_chinese';
  } 
  else if (className.includes('pet') || className.includes('瓶')) {
    materialType = 'PLASTIC_BOTTLE';
    threshold = CONFIG.detection.PLASTIC_BOTTLE;
    hasStrongKeyword = className.includes('pet');
    detectionFormat = 'legacy_keyword';
  }
  else if (className.includes('metal') || className.includes('can')) {
    materialType = 'METAL_CAN';
    threshold = CONFIG.detection.METAL_CAN;
    hasStrongKeyword = false;
    detectionFormat = 'legacy_keyword';
  } 
  else if (className.includes('plastic') || className.includes('bottle')) {
    materialType = 'PLASTIC_BOTTLE';
    threshold = CONFIG.detection.PLASTIC_BOTTLE;
    hasStrongKeyword = false;
    detectionFormat = 'legacy_keyword';
  } 
  else if (className.includes('玻璃') || className.includes('glass')) {
    materialType = 'GLASS';
    threshold = CONFIG.detection.GLASS;
    hasStrongKeyword = className.includes('玻璃');
    detectionFormat = 'glass_detected';
  }
  
  const confidencePercent = Math.round(probability * 100);
  
  if (probability < CONFIG.detection.minConfidenceRetry && materialType === 'UNKNOWN') {
    return 'UNKNOWN';
  }
  
  if (materialType !== 'UNKNOWN' && probability < threshold) {
    const relaxedThreshold = detectionFormat === 'new_standard' ? threshold * 0.70 : threshold * 0.80;
    
    if (hasStrongKeyword && probability >= relaxedThreshold) {
      log(`🎯 ${materialType} detected (${confidencePercent}% - keyword match)`, 'detection');
      return materialType;
    }
    
    if (detectionFormat === 'new_standard' && probability >= 0.45) {
      log(`🎯 ${materialType} detected (${confidencePercent}% - standard format)`, 'detection');
      return materialType;
    }
    
    log(`❌ Low confidence: ${confidencePercent}%`, 'warning');
    return 'UNKNOWN';
  }
  
  if (materialType !== 'UNKNOWN') {
    log(`✅ ${materialType} detected (${confidencePercent}%)`, 'detection');
  }
  
  return materialType;
}

// ============================================
// HARDWARE CONTROL
// ============================================
async function executeCommand(action, params = {}) {
  const deviceType = 1;
  
  let apiUrl, apiPayload;
  
  switch (action) {
    case 'openGate':
      apiUrl = `${CONFIG.local.baseUrl}/system/serial/motorSelect`;
      apiPayload = { moduleId: state.moduleId, motorId: '01', type: '03', deviceType };
      log('🚪 Opening gate...', 'info');
      break;
      
    case 'closeGate':
      apiUrl = `${CONFIG.local.baseUrl}/system/serial/motorSelect`;
      apiPayload = { moduleId: state.moduleId, motorId: '01', type: '01', deviceType };
      log('🚪 Closing gate...', 'info');
      break;
      
    case 'getWeight':
      apiUrl = `${CONFIG.local.baseUrl}/system/serial/getWeight`;
      apiPayload = { moduleId: state.moduleId, type: '00' };
      break;
      
    case 'calibrateWeight':
      apiUrl = `${CONFIG.local.baseUrl}/system/serial/weightCalibration`;
      apiPayload = { moduleId: state.moduleId, type: '00' };
      break;
      
    case 'takePhoto':
      apiUrl = `${CONFIG.local.baseUrl}/system/camera/process`;
      apiPayload = {};
      break;
      
    case 'stepperMotor':
      apiUrl = `${CONFIG.local.baseUrl}/system/serial/stepMotorSelect`;
      apiPayload = {
        moduleId: CONFIG.motors.stepper.moduleId,
        id: params.position,
        type: params.position,
        deviceType
      };
      break;
      
    case 'customMotor':
      apiUrl = `${CONFIG.local.baseUrl}/system/serial/motorSelect`;
      apiPayload = {
        moduleId: state.moduleId,
        motorId: params.motorId,
        type: params.type,
        deviceType
      };
      break;
      
    default:
      throw new Error(`Unknown action: ${action}`);
  }
  
  try {
    await axios.post(apiUrl, apiPayload, {
      timeout: CONFIG.local.timeout,
      headers: { 'Content-Type': 'application/json' }
    });
    
    if (action === 'takePhoto') await delay(CONFIG.timing.photoDelay);
    if (action === 'getWeight') await delay(CONFIG.timing.weightDelay);
    
  } catch (error) {
    log(`${action} failed: ${error.message}`, 'error');
    throw error;
  }
}

// ============================================
// REJECTION CYCLE
// ============================================
async function executeRejectionCycle() {
  log('❌ Rejecting item - reversing belt', 'warning');

  try {
    await executeCommand('customMotor', CONFIG.motors.belt.reverse);
    await delay(CONFIG.timing.beltReverse);
    await executeCommand('customMotor', CONFIG.motors.belt.stop);
    
    trackDetectionAttempt(false, state.detectionRetries);

    mqttClient.publish(`rvm/${DEVICE_ID}/item/rejected`, JSON.stringify({
      deviceId: CONFIG.device.id,
      reason: 'LOW_CONFIDENCE',
      sessionCode: state.sessionCode,
      retries: state.detectionRetries,
      timestamp: new Date().toISOString()
    }));

  } catch (error) {
    log(`Rejection error: ${error.message}`, 'error');
  }

  state.aiResult = null;
  state.weight = null;
  state.detectionRetries = 0;
  state.awaitingDetection = false;
  state.cycleInProgress = false;
  state.itemAlreadyPositioned = false;

  if (state.autoCycleEnabled) {
    await scheduleNextPhotoWithPositioning();
  }
}

// ============================================
// AUTO CYCLE (OPTIMIZED)
// ============================================
async function executeAutoCycle() {
  if (!state.aiResult || !state.weight || state.weight.weight <= 1) {
    state.cycleInProgress = false;
    return;
  }

  const cycleStartTime = Date.now();
  state.itemsProcessed++;
  
  trackDetectionAttempt(true, state.detectionRetries);
  
  if (state.itemAlreadyPositioned && state.detectionRetries > 0) {
    state.detectionStats.positioningHelped++;
  }
  
  const cycleData = {
    deviceId: CONFIG.device.id,
    material: state.aiResult.materialType,
    weight: state.weight.weight,
    sessionCode: state.sessionCode,
    itemNumber: state.itemsProcessed,
    detectionRetries: state.detectionRetries,
    itemWasPositioned: state.itemAlreadyPositioned,
    timestamp: new Date().toISOString()
  };
  
  log(`⚡ Item #${state.itemsProcessed}: ${cycleData.material} (${cycleData.weight}g)`, 'success');

  mqttClient.publish(CONFIG.mqtt.topics.cycleComplete, JSON.stringify(cycleData));

  try {
    if (cycleData.material === 'PLASTIC_BOTTLE') {
      startContinuousCompactor().catch(err => log(`Compactor bg error: ${err.message}`, 'error'));
    } else {
      log('🔨 Skipping compactor (metal can - auto-crushed)', 'crusher');
    }

    await executeCommand('customMotor', CONFIG.motors.belt.toStepper);
    await delay(CONFIG.timing.beltToStepper);
    
    await executeCommand('customMotor', CONFIG.motors.belt.stop);

    const targetPosition = cycleData.material === 'METAL_CAN' 
      ? CONFIG.motors.stepper.positions.metalCan
      : CONFIG.motors.stepper.positions.plasticBottle;
    
    await executeCommand('stepperMotor', { position: targetPosition });
    await delay(CONFIG.timing.stepperRotate);

    await delay(CONFIG.timing.itemDropDelay);

    resetCompactorIdleTimer();

    executeCommand('stepperMotor', { position: CONFIG.motors.stepper.positions.home })
      .catch(err => log(`Stepper home error: ${err.message}`, 'error'));
    
    await delay(200);

    trackCycleTime(cycleStartTime);
    
    if (state.autoCycleEnabled) {
      resetInactivityTimer();
    }

  } catch (error) {
    log(`Cycle error: ${error.message}`, 'error');
  }

  state.aiResult = null;
  state.weight = null;
  state.cycleInProgress = false;
  state.detectionRetries = 0;
  state.awaitingDetection = false;
  state.itemAlreadyPositioned = false;

  if (state.autoCycleEnabled) {
    await scheduleNextPhotoWithPositioning();
  }
}

// ============================================
// SESSION TRANSITION HELPERS
// ============================================
function notifySessionEnded() {
  if (state.sessionEndNotified || !state.sessionCode) return;
  state.sessionEndNotified = true;

  mqttClient.publish(CONFIG.mqtt.topics.status, JSON.stringify({
    deviceId: CONFIG.device.id,
    status: 'session_ended',
    event: 'session_ended',
    sessionCode: state.sessionCode,
    itemsProcessed: state.itemsProcessed,
    sessionType: 'guest',
    ...AGENT_FEATURES,
    timestamp: new Date().toISOString()
  }), { qos: 1 });

  log(`📤 Session end sent to backend (Code: ${state.sessionCode}, Items: ${state.itemsProcessed})`, 'info');
}

async function closeGateSafely() {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      await executeCommand('closeGate');
      await delay(300);
      log(`✅ Gate close command ${attempt} sent`, 'success');
    } catch (error) {
      log(`❌ Gate close attempt ${attempt} failed: ${error.message}`, 'error');
    }
  }
}

function publishReadyState() {
  mqttClient.publish(CONFIG.mqtt.topics.status, JSON.stringify({
    deviceId: CONFIG.device.id,
    status: 'ready',
    event: 'reset_complete',
    isReady: true,
    autoCycleEnabled: false,
    ...AGENT_FEATURES,
    timestamp: new Date().toISOString()
  }), { qos: 1 });

  // Only show "Press Start" if no new user is already queued
  if (!state.pendingGuestStart) {
    mqttClient.publish(CONFIG.mqtt.topics.screenState, JSON.stringify({
      deviceId: CONFIG.device.id,
      state: 'waiting_for_guest',
      message: 'Press Start to begin',
      timestamp: new Date().toISOString()
    }));
  }
}

function queueGuestStart(payload) {
  state.pendingGuestStart = { ...payload, _receivedAt: Date.now() };

  mqttClient.publish(CONFIG.mqtt.topics.status, JSON.stringify({
    deviceId: CONFIG.device.id,
    status: 'resetting',
    event: 'guest_start_queued',
    sessionCode: payload.sessionCode,
    ...AGENT_FEATURES,
    timestamp: new Date().toISOString()
  }));
}

function processPendingGuestStart() {
  const pending = state.pendingGuestStart;
  if (!pending) return;
  state.pendingGuestStart = null;

  if (Date.now() - pending._receivedAt > CONFIG.timing.pendingStartMaxAge) {
    log(`⚠️ Dropping stale queued guest start (${pending.sessionCode})`, 'warning');
    return;
  }

  log(`▶️ Starting queued guest session (${pending.sessionCode})`, 'info');
  startGuestSession(pending).catch(err =>
    log(`Queued session start error: ${err.message}`, 'error')
  );
}

// ============================================
// GUEST SESSION MANAGEMENT
// ============================================
async function startGuestSession(sessionData) {
  state.sessionCount++;
  
  console.log('\n' + '='.repeat(50));
  console.log(`🎬 GUEST SESSION #${state.sessionCount} START`);
  console.log('='.repeat(50));
  
  log('🎬 Starting guest session', 'info');
  
  try {
    state.isReady = false;
    
    state.sessionId = sessionData.sessionId;
    state.sessionCode = sessionData.sessionCode;
    state.isGuestSession = true;
    state.sessionEndNotified = false;
    
    state.autoCycleEnabled = true;
    state.itemsProcessed = 0;
    state.sessionStartTime = new Date();
    startSessionTimers();
    
    await executeCommand('customMotor', CONFIG.motors.belt.stop);
    await stopCompactor();
    
    await executeCommand('stepperMotor', { position: CONFIG.motors.stepper.positions.home });
    await delay(CONFIG.timing.resetHomeDelay);
    
    await executeCommand('calibrateWeight');
    await delay(CONFIG.timing.calibrationDelay);
    
    // Session may have been ended while preparing
    if (!state.autoCycleEnabled) {
      log('ℹ️ Session ended during start - not opening gate', 'info');
      return;
    }
    
    await executeCommand('openGate');
    await delay(CONFIG.timing.commandDelay);
    
    mqttClient.publish(CONFIG.mqtt.topics.screenState, JSON.stringify({
      deviceId: CONFIG.device.id,
      state: 'session_active',
      message: 'Insert your items',
      sessionType: 'guest',
      timestamp: new Date().toISOString()
    }));
    
    mqttClient.publish(CONFIG.mqtt.topics.status, JSON.stringify({
      deviceId: CONFIG.device.id,
      status: 'session_active',
      event: 'session_started',
      sessionType: 'guest',
      sessionId: state.sessionId,
      sessionCode: state.sessionCode,
      ...AGENT_FEATURES,
      timestamp: new Date().toISOString()
    }), { qos: 1 });
    
    log('⏳ Waiting 4 seconds for first item...', 'info');
    await delay(4000);
    
    if (!state.autoCycleEnabled) {
      log('ℹ️ Session ended before first item check - not scheduling detection', 'info');
      return;
    }
    
    await scheduleNextPhotoWithPositioning();
    
    log('✅ Guest session active', 'success');
    
  } catch (error) {
    log(`❌ Session start error: ${error.message}`, 'error');
    await resetSystemForNextUser(true);
    throw error;
  }
}

// ✅ Single-flight reset: concurrent callers share one reset; queued start runs right after
function resetSystemForNextUser(forceStop = false, { skipGateClose = false } = {}) {
  if (state.resetPromise) {
    log('🔁 Reset already in progress - joining existing reset', 'debug');
    return state.resetPromise;
  }

  state.resetPromise = performReset(forceStop, skipGateClose).finally(() => {
    state.resetPromise = null;
    processPendingGuestStart();
  });

  return state.resetPromise;
}

async function performReset(forceStop, skipGateClose) {
  const resetStartTime = Date.now();

  console.log('\n' + '='.repeat(50));
  console.log(`🔄 RESET AFTER SESSION #${state.sessionCount}`);
  console.log('='.repeat(50) + '\n');

  state.resetting = true;
  state.isReady = false;
  state.autoCycleEnabled = false;
  state.awaitingDetection = false;

  if (state.autoPhotoTimer) {
    clearTimeout(state.autoPhotoTimer);
    state.autoPhotoTimer = null;
  }
  clearSessionTimers();

  // Tell backend first so it frees the device without waiting on hardware
  notifySessionEnded();

  try {
    if (!skipGateClose) {
      log('🚪 Closing gate (reset start)...', 'info');
      await closeGateSafely();
    }

    if (state.cycleInProgress) {
      log('⏳ Waiting for in-flight cycle to finish...', 'info');
      const startWait = Date.now();
      while (state.cycleInProgress && (Date.now() - startWait) < CONFIG.timing.resetCycleWaitMax) {
        await delay(200);
      }
    }

    if (state.compactorRunning) {
      // ⚡ Skip crush-finish wait when the next user is already waiting
      if (!forceStop && !state.pendingGuestStart) await delay(2000);
      await stopCompactor();
    }

    await executeCommand('customMotor', CONFIG.motors.belt.stop);

  } catch (error) {
    log(`Reset error: ${error.message}`, 'error');
  } finally {
    state.aiResult = null;
    state.weight = null;
    state.sessionId = null;
    state.sessionCode = null;
    state.calibrationAttempts = 0;
    state.cycleInProgress = false;
    state.itemsProcessed = 0;
    state.sessionStartTime = null;
    state.detectionRetries = 0;
    state.isGuestSession = false;
    state.lastItemTime = null;
    state.itemAlreadyPositioned = false;

    clearSessionTimers();

    state.resetting = false;
    state.isReady = true;

    console.log('='.repeat(50));
    console.log('✅ READY FOR NEXT USER');
    console.log('='.repeat(50) + '\n');

    publishReadyState();

    log(`⏱️ Reset completed in ${Date.now() - resetStartTime}ms`, 'perf');
  }
}

// ============================================
// SESSION TIMERS
// ============================================

async function handleSessionTimeout(reason) {
  if (!state.isGuestSession || state.resetPromise || state.resetting) {
    log(`⏱️ Timeout (${reason}) ignored - no active session or reset already running`, 'debug');
    return;
  }

  log(`⏱️ Session timeout: ${reason}`, 'warning');

  state.resetting = true;
  state.isReady = false;
  state.autoCycleEnabled = false;
  state.awaitingDetection = false;

  if (state.autoPhotoTimer) {
    clearTimeout(state.autoPhotoTimer);
    state.autoPhotoTimer = null;
  }

  try {
    if (state.sessionCode) {
      mqttClient.publish(CONFIG.mqtt.topics.status, JSON.stringify({
        deviceId: CONFIG.device.id,
        status: 'session_timeout',
        event: 'session_timeout',
        reason: reason,
        sessionCode: state.sessionCode,
        itemsProcessed: state.itemsProcessed,
        sessionType: 'guest',
        ...AGENT_FEATURES,
        timestamp: new Date().toISOString()
      }), { qos: 1 });
    }
  } catch (error) {
    // Ignore
  }

  log('🚪 Closing gate immediately (timeout)', 'warning');
  await closeGateSafely();

  await resetSystemForNextUser(false, { skipGateClose: true });
}

function resetInactivityTimer() {
  if (state.sessionTimeoutTimer) {
    clearTimeout(state.sessionTimeoutTimer);
  }
  
  state.lastActivityTime = Date.now();
  
  state.sessionTimeoutTimer = setTimeout(() => {
    handleSessionTimeout('inactivity');
  }, CONFIG.timing.sessionTimeout);
}

function startSessionTimers() {
  resetInactivityTimer();
  
  if (state.maxDurationTimer) {
    clearTimeout(state.maxDurationTimer);
  }
  
  state.maxDurationTimer = setTimeout(() => {
    handleSessionTimeout('max_duration');
  }, CONFIG.timing.sessionMaxDuration);
}

function clearSessionTimers() {
  if (state.sessionTimeoutTimer) {
    clearTimeout(state.sessionTimeoutTimer);
    state.sessionTimeoutTimer = null;
  }
  
  if (state.maxDurationTimer) {
    clearTimeout(state.maxDurationTimer);
    state.maxDurationTimer = null;
  }
}

// ============================================
// WEBSOCKET
// ============================================
function connectWebSocket() {
  if (state.ws) {
    try {
      state.ws.removeAllListeners();
      state.ws.close();
    } catch (e) {
      // Ignore
    }
    state.ws = null;
  }
  
  state.ws = new WebSocket(CONFIG.local.wsUrl);
  
  state.ws.on('open', () => {
    log('✅ WebSocket connected', 'success');

    activateCanCompressorOnce().catch(err =>
      log(`Can compressor activation error: ${err.message}`, 'error')
    );
  });
  
  state.ws.on('message', async (data) => {
    try {
      const message = JSON.parse(data.toString());
      
      if (message.function === '01') {
        log(`ℹ️ WS moduleId received: ${message.moduleId} (ignored - using hardcoded ${HARDCODED_MODULE_ID})`, 'debug');
        return;
      }
      
      if (message.function === 'aiPhoto') {
        const aiData = JSON.parse(message.data);
        const materialType = determineMaterialType(aiData);
        
        state.aiResult = {
          matchRate: Math.round((aiData.probability || 0) * 100),
          materialType: materialType,
          className: aiData.className,
          taskId: aiData.taskId,
          timestamp: new Date().toISOString()
        };
        
        mqttClient.publish(CONFIG.mqtt.topics.aiResult, JSON.stringify(state.aiResult));
        
        if (state.autoCycleEnabled && state.awaitingDetection) {
          state.awaitingDetection = false;
          log('🔍 AI detection complete - measuring weight...', 'detection');
          setTimeout(() => {
            executeCommand('getWeight').catch(err => log(`getWeight error: ${err.message}`, 'error'));
          }, 100);
        }
        return;
      }
      
      if (message.function === 'deviceStatus') {
        const binCode = parseInt(message.data);
        
        const binStatusMap = {
          0: { name: 'Plastic (PET)', key: 'plastic', critical: true },
          1: { name: 'Metal Can', key: 'metal', critical: true },
          2: { name: 'Right Bin', key: 'right', critical: false },
          3: { name: 'Glass', key: 'glass', critical: false },
          4: { name: 'Infrared Sensor', key: null, critical: false, isObjectSensor: true }
        };
        
        const binInfo = binStatusMap[binCode];
        
        if (binInfo) {
          if (binInfo.isObjectSensor) {
            return;
          }
          
          log(`⚠️ ${binInfo.name} bin full`, 'warning');
          
          if (binInfo.key) {
            state.binStatus[binInfo.key] = true;
          }
          
          mqttClient.publish(CONFIG.mqtt.topics.binStatus, JSON.stringify({
            deviceId: CONFIG.device.id,
            binCode: binCode,
            binName: binInfo.name,
            binKey: binInfo.key,
            isFull: true,
            critical: binInfo.critical,
            binStatus: state.binStatus,
            timestamp: new Date().toISOString()
          }), { 
            qos: 1,
            retain: true
          });
          
          mqttClient.publish(CONFIG.mqtt.topics.screenState, JSON.stringify({
            deviceId: CONFIG.device.id,
            state: 'bin_full_warning',
            message: `${binInfo.name} bin is full`,
            binCode: binCode,
            timestamp: new Date().toISOString()
          }));
          
          if (binInfo.critical && state.autoCycleEnabled) {
            const currentMaterialBin = state.aiResult?.materialType === 'METAL_CAN' ? 'metal' : 'plastic';
            
            if (binInfo.key === currentMaterialBin) {
              setTimeout(async () => {
                await handleSessionTimeout('bin_full');
              }, 2000);
            }
          }
        }
        
        return;
      }
      
      if (message.function === '06') {
        const weightValue = parseFloat(message.data) || 0;
        const coefficient = CONFIG.weight.coefficients[1];
        const calibratedWeight = weightValue * (coefficient / 1000);
        
        state.weight = {
          weight: Math.round(calibratedWeight * 10) / 10,
          rawWeight: weightValue,
          coefficient: coefficient,
          timestamp: new Date().toISOString()
        };
        
        mqttClient.publish(CONFIG.mqtt.topics.weightResult, JSON.stringify(state.weight));
        
        if (state.aiResult && state.autoCycleEnabled && !state.cycleInProgress) {
          log(`⚖️ Final weight: ${state.weight.weight}g`, 'info');
          
          if (state.weight.weight <= 0 && state.calibrationAttempts < 2) {
            state.calibrationAttempts++;
            setTimeout(async () => {
              try {
                await executeCommand('calibrateWeight');
                setTimeout(() => {
                  executeCommand('getWeight').catch(err => log(`getWeight error: ${err.message}`, 'error'));
                }, CONFIG.timing.calibrationDelay);
              } catch (err) {
                log(`Recalibration error: ${err.message}`, 'error');
              }
            }, 200);
            return;
          }
          
          if (state.weight.weight > 0) state.calibrationAttempts = 0;
          
          if (state.weight.weight < CONFIG.detection.minValidWeight) {
            log('⚠️ Weight too low after photo - skipping', 'warning');
            state.aiResult = null;
            state.weight = null;
            state.itemAlreadyPositioned = false;
            
            await scheduleNextPhotoWithPositioning();
            return;
          }
          
          if (state.aiResult.materialType === 'UNKNOWN') {
            if (state.detectionRetries < CONFIG.detection.maxRetries) {
              state.detectionRetries++;
              log(`🔄 Unknown material - retry ${state.detectionRetries}/${CONFIG.detection.maxRetries} in ${CONFIG.detection.retryDelay}ms`, 'warning');
              
              state.awaitingDetection = true;
              state.aiResult = null;
              
              setTimeout(async () => {
                if (!state.autoCycleEnabled) return;
                try {
                  log('📸 Retaking photo...', 'camera');
                  await executeCommand('takePhoto');
                } catch (err) {
                  log(`Retry photo error: ${err.message}`, 'error');
                  state.awaitingDetection = false;
                  state.cycleInProgress = true;
                  executeRejectionCycle();
                }
              }, CONFIG.detection.retryDelay);
              
              return;
            }
            
            log(`❌ Unknown material after ${state.detectionRetries} retries - rejecting`, 'warning');
            state.cycleInProgress = true;
            executeRejectionCycle();
            return;
          }
          
          log('✅ Starting auto cycle...', 'success');
          state.cycleInProgress = true;
          executeAutoCycle();
        }
        return;
      }
      
    } catch (error) {
      log(`WS error: ${error.message}`, 'error');
    }
  });
  
  state.ws.on('error', (error) => {
    log(`WS error: ${error.message}`, 'error');
  });
  
  state.ws.on('close', () => {
    setTimeout(() => connectWebSocket(), 5000);
  });
}

// ============================================
// MQTT
// ============================================
const mqttClient = mqtt.connect(CONFIG.mqtt.brokerUrl, {
  username: CONFIG.mqtt.username,
  password: CONFIG.mqtt.password,
  ca: fs.readFileSync(CONFIG.mqtt.caFile),
  rejectUnauthorized: false
});

mqttClient.on('connect', () => {
  log('✅ MQTT connected', 'success');
  
  mqttClient.subscribe(CONFIG.mqtt.topics.commands, { qos: 1 });
  mqttClient.subscribe(CONFIG.mqtt.topics.guestStart, { qos: 1 });
  
  mqttClient.publish(CONFIG.mqtt.topics.status, JSON.stringify({
    deviceId: CONFIG.device.id,
    status: 'online',
    event: 'device_connected',
    mode: 'guest_only',
    sensorEnabled: false,
    ...AGENT_FEATURES,
    timestamp: new Date().toISOString()
  }), { retain: true });
  
  if (!state.autoCycleEnabled && !state.resetting && !state.resetPromise) {
    state.isReady = true;
    log(`✅ System ready - moduleId hardcoded to ${HARDCODED_MODULE_ID}`, 'success');
    
    mqttClient.publish(CONFIG.mqtt.topics.status, JSON.stringify({
      deviceId: CONFIG.device.id,
      status: 'ready',
      event: 'startup_ready',
      moduleId: state.moduleId,
      isReady: true,
      mode: 'guest_only',
      sensorEnabled: false,
      ...AGENT_FEATURES,
      timestamp: new Date().toISOString()
    }));
    
    mqttClient.publish(CONFIG.mqtt.topics.screenState, JSON.stringify({
      deviceId: CONFIG.device.id,
      state: 'waiting_for_guest',
      message: 'Press Start to begin',
      timestamp: new Date().toISOString()
    }));
  } else {
    log('ℹ️ MQTT reconnected during active session/reset - not announcing ready', 'info');
  }
  
  mqttClient.publish(CONFIG.mqtt.topics.binStatus, JSON.stringify({
    deviceId: CONFIG.device.id,
    binStatus: state.binStatus,
    timestamp: new Date().toISOString()
  }), { 
    qos: 1, 
    retain: true 
  });
  
  log('📤 Initial bin status published', 'info');
  
  connectWebSocket();
  heartbeat.start();
});

mqttClient.on('message', async (topic, message) => {
  try {
    const payload = JSON.parse(message.toString());
    
    // ============================================
    // GUEST START
    // ============================================
    if (topic === CONFIG.mqtt.topics.guestStart) {
      if (payload.sessionCode && payload.sessionCode === state.sessionCode && state.autoCycleEnabled) {
        log(`ℹ️ Duplicate guestStart for active session ${payload.sessionCode} - ignored`, 'debug');
        return;
      }

      // ⚡ A session is still running: end it now and queue the new one
      if (state.autoCycleEnabled && !state.resetting && !state.resetPromise) {
        queueGuestStart(payload);
        log(`⚡ Session active - ending it, guest session ${payload.sessionCode} queued`, 'info');
        resetSystemForNextUser(false).catch(err => log(`Reset error: ${err.message}`, 'error'));
        return;
      }

      // ⚡ Ending / resetting: queue, starts the moment reset finishes
      if (state.resetting || state.resetPromise || !state.isReady) {
        queueGuestStart(payload);
        log(`⏳ Reset in progress - guest session ${payload.sessionCode} queued`, 'info');
        return;
      }

      await startGuestSession(payload);
      return;
    }
    
    // ============================================
    // COMMANDS
    // ============================================
    if (topic === CONFIG.mqtt.topics.commands) {
      
      if (payload.action === 'getBinStatus') {
        log('📊 Bin status requested', 'info');
        
        mqttClient.publish(CONFIG.mqtt.topics.binStatus, JSON.stringify({
          deviceId: CONFIG.device.id,
          binStatus: state.binStatus,
          timestamp: new Date().toISOString()
        }), { 
          qos: 1, 
          retain: true 
        });
        
        return;
      }
      
      if (payload.action === 'resetBinStatus') {
        log('🗑️ Resetting bin status', 'info');
        
        const params = payload.params || {};
        
        if (params.resetAll) {
          state.binStatus.plastic = false;
          state.binStatus.metal = false;
          state.binStatus.right = false;
          state.binStatus.glass = false;
          log('✅ All bins reset', 'success');
        } else if (params.binCode !== undefined) {
          const binMap = { 0: 'plastic', 1: 'metal', 2: 'right', 3: 'glass' };
          const binKey = binMap[params.binCode];
          
          if (binKey) {
            state.binStatus[binKey] = false;
            log(`✅ ${binKey} bin reset`, 'success');
          }
        }
        
        mqttClient.publish(CONFIG.mqtt.topics.binStatus, JSON.stringify({
          deviceId: CONFIG.device.id,
          action: 'reset',
          binStatus: state.binStatus,
          timestamp: new Date().toISOString()
        }), { 
          qos: 1, 
          retain: true 
        });
        
        return;
      }
      
      if (payload.action === 'testBinFull') {
        const binCode = payload.params?.binCode || 0;
        
        const binStatusMap = {
          0: { name: 'Plastic (PET)', key: 'plastic' },
          1: { name: 'Metal Can', key: 'metal' }
        };
        
        const binInfo = binStatusMap[binCode];
        
        if (binInfo && binInfo.key) {
          state.binStatus[binInfo.key] = true;
          
          mqttClient.publish(CONFIG.mqtt.topics.binStatus, JSON.stringify({
            deviceId: CONFIG.device.id,
            binCode: binCode,
            binName: binInfo.name,
            binKey: binInfo.key,
            isFull: true,
            binStatus: state.binStatus,
            timestamp: new Date().toISOString()
          }), { 
            qos: 1,
            retain: true 
          });
          
          log(`🧪 TEST: Marked ${binInfo.name} bin as full`, 'warning');
        }
        
        return;
      }
      
      if (payload.action === 'getStatus') {
        mqttClient.publish(CONFIG.mqtt.topics.status, JSON.stringify({
          deviceId: CONFIG.device.id,
          status: state.isReady ? 'ready' : 'initializing',
          event: 'status_response',
          isReady: state.isReady,
          autoCycleEnabled: state.autoCycleEnabled,
          resetting: state.resetting || !!state.resetPromise,
          compactorRunning: state.compactorRunning,
          moduleId: state.moduleId,
          sessionCode: state.sessionCode,
          pendingSessionCode: state.pendingGuestStart?.sessionCode || null,
          detectionStats: state.detectionStats,
          mode: 'guest_only',
          sensorEnabled: false,
          ...AGENT_FEATURES,
          timestamp: new Date().toISOString()
        }));
        
        return;
      }
      
      if (payload.action === 'getDetectionStats') {
        logDetectionStats();
        return;
      }
      
      if (payload.action === 'emergencyStop') {
        state.autoCycleEnabled = false;
        state.awaitingDetection = false;
        state.pendingGuestStart = null;
        
        if (state.autoPhotoTimer) {
          clearTimeout(state.autoPhotoTimer);
          state.autoPhotoTimer = null;
        }
        clearSessionTimers();
        
        try { await executeCommand('closeGate'); } catch (e) { /* ignore */ }
        try { await executeCommand('customMotor', CONFIG.motors.belt.stop); } catch (e) { /* ignore */ }
        await stopCompactor();
        
        state.cycleInProgress = false;
        state.resetting = false;
        state.isReady = false;
        log('🛑 EMERGENCY STOP - send forceReset to recover', 'warning');
        return;
      }
      
      if (payload.action === 'forceReset') {
        state.cycleInProgress = false;
        await resetSystemForNextUser(true);
        return;
      }
      
      if (payload.action === 'endSession') {
        console.log('\n' + '🚨'.repeat(25));
        console.log('🛑 END SESSION COMMAND RECEIVED');
        console.log('🚨'.repeat(25) + '\n');

        const hasSession = state.isGuestSession || state.autoCycleEnabled;

        // ⚡ Already idle: nothing to reset, report ready instantly
        if (!hasSession && !state.resetPromise && !state.resetting) {
          log('ℹ️ No active session - already idle, reporting ready', 'info');
          executeCommand('closeGate').catch(() => {});
          state.isReady = true;
          publishReadyState();
          return;
        }

        // Reset already running (e.g. timeout): just join it
        if (state.resetPromise) {
          log('🔁 Reset already running - endSession joins it', 'debug');
          await state.resetPromise;
          return;
        }

        // ⚡ Lock synchronously so a guestStart arriving right after is QUEUED
        state.resetting = true;
        state.isReady = false;
        state.autoCycleEnabled = false;
        state.awaitingDetection = false;

        if (state.autoPhotoTimer) {
          clearTimeout(state.autoPhotoTimer);
          state.autoPhotoTimer = null;
        }

        notifySessionEnded();

        log('🚪 IMMEDIATE GATE CLOSE', 'warning');
        await closeGateSafely();

        await resetSystemForNextUser(false, { skipGateClose: true });
        return;
      }
      
      if (payload.action === 'runDiagnostics') {
        runDiagnostics();
        return;
      }
      
      await executeCommand(payload.action, payload.params);
    }
    
  } catch (error) {
    log(`MQTT error: ${error.message}`, 'error');
  }
});

mqttClient.on('error', (error) => {
  log(`MQTT error: ${error.message}`, 'error');
});

// ============================================
// SHUTDOWN
// ============================================
function gracefulShutdown() {
  console.log('\n⏹️ Shutting down...\n');
  
  heartbeat.stop();
  stopCompactor();
  
  if (state.autoPhotoTimer) clearTimeout(state.autoPhotoTimer);
  clearSessionTimers();
  
  mqttClient.publish(CONFIG.mqtt.topics.status, JSON.stringify({
    deviceId: CONFIG.device.id,
    status: 'offline',
    timestamp: new Date().toISOString()
  }), { retain: true });
  
  if (state.ws) {
    try {
      state.ws.removeAllListeners();
      state.ws.close();
    } catch (e) {
      // Ignore
    }
  }
  
  setTimeout(() => {
    mqttClient.end();
    process.exit(0);
  }, 1000);
}

process.on('SIGINT', gracefulShutdown);
process.on('SIGTERM', gracefulShutdown);

process.on('uncaughtException', (error) => {
  log(`Uncaught exception: ${error.message}`, 'error');
  console.error(error);
  gracefulShutdown();
});

process.on('unhandledRejection', (error) => {
  log(`Unhandled rejection: ${error?.message || error}`, 'error');
  console.error(error);
});

// ============================================
// STARTUP
// ============================================
console.log('='.repeat(50));
console.log('🚀 RVM AGENT - GUEST MODE - SPEED OPTIMIZED');
console.log('='.repeat(50));
console.log(`Device: ${CONFIG.device.id}`);
console.log(`Agent version: ${AGENT_FEATURES.agentVersion}`);
console.log(`Module ID: ${HARDCODED_MODULE_ID} (HARDCODED)`);
console.log(`Config: ${machineConfigPath}`);
console.log('Mode: Guest users only');
console.log('Object Sensor: DISABLED (automatic belt movement)');
console.log('Session timeout: 5 minutes inactivity');
console.log('✅ Gate closes IMMEDIATELY on session end');
console.log('✅ Bin status tracking with retain flag');
console.log('✅ One-time can compressor activation on WebSocket connect');
console.log('⚡ Immediate restart: new session queued during end/reset');
console.log('⚡ SPEED OPTIMIZED: ~6.5s/item');
console.log('='.repeat(50) + '\n');