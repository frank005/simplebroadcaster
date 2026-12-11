// Web SDK Testing Client
AgoraRTC.setParameter("SHOW_GLOBAL_CLIENT_LIST", true);
AgoraRTC.setLogLevel(4);

const THEME_STORAGE_KEY = 'simplebroadcaster-theme';

function getTheme() {
    const t = document.documentElement.getAttribute('data-theme');
    return t === 'light' ? 'light' : 'dark';
}

function setTheme(theme) {
    const next = theme === 'light' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    try {
        localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch (e) {
        /* ignore quota / private mode */
    }
    updateThemeToggleUI();
}

function updateThemeToggleUI() {
    const btn = document.getElementById('themeToggle');
    if (!btn) return;
    const isDark = getTheme() === 'dark';
    btn.textContent = isDark ? 'Light' : 'Dark';
    btn.setAttribute('aria-pressed', isDark ? 'true' : 'false');
    btn.setAttribute('aria-label', isDark ? 'Switch to light mode' : 'Switch to dark mode');
}

function toggleTheme() {
    setTheme(getTheme() === 'dark' ? 'light' : 'dark');
}


//overide the RTCPeerConnection to count the number of PeerConnections created
let pcCounter = 0;

(function () {
    const Orig = window.RTCPeerConnection;
  
    window.RTCPeerConnection = function (...args) {
      const pc = new Orig(...args);
  
      // Fire your custom hook
      window.dispatchEvent(new CustomEvent("peer-connection-created", {
        detail: { pc, args }
      }));
  
      return pc;
    };
  
    window.RTCPeerConnection.prototype = Orig.prototype;
    window.RTCPeerConnection.prototype.constructor = window.RTCPeerConnection;
  })();

  window.addEventListener("peer-connection-created", (ev) => {
    pcCounter++;
    console.log("PC created:", pcCounter);
    log(`PC created: ${pcCounter}`);
    updatePCCounterDisplay();
  });

// Global state management
let testState = {
    isRunning: false,
    clients: [],
    testTimer: null,
    timeRemaining: 0,
    hostCycleAbort: null,
    intersectionObserver: null,
    audienceCells: [],
    synthAudioContext: null, // shared so every host's oscillator runs (per-host AudioContexts stay suspended after first await)
    sharedCameraTrack: null, // one camera capture shared by all hosts (each host publishes a clone)
    sharedCameraPromise: null
};

// Test configuration
let testConfig = {
    appId: '',
    appCertificate: '',
    hostsCount: 1,
    audiencesCount: 5,
    channelName: 'simplebroadcast',
    audienceType: 'interactive', // interactive|broadcast
    testDuration: 60,
    audienceJoinInterval: 0, // seconds; 0 or empty = immediate joins (current behavior)
    hostPublishDuration: 0, // seconds; 0 = hosts stay entire test (no cycling)
    hostRejoinInterval: 0, // seconds; gap between leave and rejoin
    hostStaggerOffset: 0, // seconds; each host delays start by index * offset
    hostRandomTiming: false, // if true, randomize publish/rejoin each cycle
    hostPublishMax: 0, // max publish duration (min = hostPublishDuration)
    hostRejoinMax: 0, // max rejoin interval (min = hostRejoinInterval)
    geoRegions: [], // array of area codes to round-robin for audiences
    useStringUid: false, // if true, use string UID based on account name
    stringUidPrefix: '', // account name prefix for string UIDs
    publishAudio: true, // if true, publish synthetic audio track
    publishCamera: false, // if true, every host publishes camera video
    maxHostVideos: 0, // camera mode: max host video streams each audience subscribes to (0 = all)
    renderHostVideos: 1, // camera mode: how many of those subscribed host videos get rendered on screen
    hostResolution: 'default' // default | 120p..4k (used when audiencesCount === 0 && hostsCount > 0)
};

const HOST_RESOLUTION_CONFIGS = {
    'default': null,
    '120p': '120p_1',
    '180p': '180p_1',
    '240p': '240p_1',
    '360p': '360p_1',
    '480p': '480p_1',
    '720p': '720p_1',
    '1080p': '1080p_1',
    '1440p': { width: 2560, height: 1440, frameRate: 30, bitrateMax: 4800 },
    '4k': { width: 3840, height: 2160, frameRate: 30, bitrateMax: 8000 }
};

async function generateRtcToken(channelName, uid, role) {
    if (!testConfig.appCertificate) {
        return null;
    }
    if (typeof RtcTokenBuilder === 'undefined') {
        throw new Error('RtcTokenBuilder is not loaded');
    }
    const expireSeconds = Math.max(3600, (testConfig.testDuration || 60) + 300);
    if (typeof uid === 'string' && uid.length > 0) {
        return await RtcTokenBuilder.buildTokenWithUserAccount(
            testConfig.appId,
            testConfig.appCertificate,
            channelName,
            uid,
            role,
            expireSeconds,
            expireSeconds
        );
    }
    return await RtcTokenBuilder.buildTokenWithUid(
        testConfig.appId,
        testConfig.appCertificate,
        channelName,
        uid || 0,
        role,
        expireSeconds,
        expireSeconds
    );
}

// One camera capture for the whole test. Opening a camera per host would not scale to 100+ hosts.
function getSharedCameraTrack() {
    if (!testState.sharedCameraPromise) {
        testState.sharedCameraPromise = AgoraRTC.createCameraVideoTrack()
            .then(track => {
                testState.sharedCameraTrack = track;
                log('Shared camera capture started (every host publishes a clone of it)');
                return track;
            })
            .catch(err => {
                testState.sharedCameraPromise = null;
                throw err;
            });
    }
    return testState.sharedCameraPromise;
}

// Each host gets its own video track backed by a clone of the shared camera.
async function createHostCameraTrack() {
    const sharedTrack = await getSharedCameraTrack();
    const trackOptions = { mediaStreamTrack: sharedTrack.getMediaStreamTrack().clone() };

    const useCustomResolution =
        testConfig.audiencesCount === 0 &&
        testConfig.hostsCount > 0 &&
        testConfig.hostResolution &&
        testConfig.hostResolution !== 'default';
    if (useCustomResolution) {
        const encoderConfig = HOST_RESOLUTION_CONFIGS[testConfig.hostResolution];
        if (encoderConfig) {
            trackOptions.encoderConfig = encoderConfig;
        }
    }
    return await AgoraRTC.createCustomVideoTrack(trackOptions);
}

function getStringUid(index) {
    const prefix = testConfig.stringUidPrefix || 'user';
    return `${prefix}-${index}`;
}

// Utility: sleep for given milliseconds
function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

// Initialize the testing client
function initializeTestingClient() {
    log('Testing client initialized');
    updateThemeToggleUI();
    const themeToggle = document.getElementById('themeToggle');
    if (themeToggle) {
        themeToggle.onclick = toggleTheme;
    }
    setupEventListeners();
    setupButtonHandlers();
    updateConfig();
    updateHostResolutionVisibility();
    updateUI();
}

// Setup event listeners for device changes
function setupEventListeners() {
    AgoraRTC.on('microphone-changed', async (changedDevice) => {
        log(`Audio device changed: ${changedDevice.state} - ${changedDevice.device.label}`);
    });
}

// Setup button event handlers
function setupButtonHandlers() {
    document.getElementById('startTest').onclick = startTest;
    document.getElementById('stopTest').onclick = stopTest;
    document.getElementById('clearLog').onclick = clearLog;
    
    // Update configuration when form changes
    document.getElementById('appId').onchange = updateConfig;
    const appCertEl = document.getElementById('appCertificate');
    if (appCertEl) appCertEl.onchange = updateConfig;
    const hostsCountEl = document.getElementById('hostsCount');
    hostsCountEl.onchange = handleCountsChange;
    hostsCountEl.oninput = handleCountsChange;
    const audiencesCountEl = document.getElementById('audiencesCount');
    audiencesCountEl.onchange = handleCountsChange;
    audiencesCountEl.oninput = handleCountsChange;
    const hostResolutionEl = document.getElementById('hostResolution');
    if (hostResolutionEl) hostResolutionEl.onchange = updateConfig;
    const maxHostVideosEl = document.getElementById('maxHostVideos');
    if (maxHostVideosEl) maxHostVideosEl.onchange = updateConfig;
    const renderHostVideosEl = document.getElementById('renderHostVideos');
    if (renderHostVideosEl) renderHostVideosEl.onchange = updateConfig;
    document.getElementById('channelName').onchange = updateConfig;
    document.getElementById('audienceType').onchange = updateConfig;
    document.getElementById('testDuration').onchange = updateConfig;
    const intervalEl = document.getElementById('audienceJoinInterval');
    if (intervalEl) intervalEl.onchange = updateConfig;
    const hostPubDurEl = document.getElementById('hostPublishDuration');
    if (hostPubDurEl) hostPubDurEl.onchange = updateConfig;
    const hostRejoinEl = document.getElementById('hostRejoinInterval');
    if (hostRejoinEl) hostRejoinEl.onchange = updateConfig;
    const hostStaggerEl = document.getElementById('hostStaggerOffset');
    if (hostStaggerEl) hostStaggerEl.onchange = updateConfig;
    const hostRandomEl = document.getElementById('hostRandomTiming');
    if (hostRandomEl) hostRandomEl.onchange = handleHostRandomToggle;
    ['hostPublishMax', 'hostRejoinMax'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.onchange = updateConfig;
    });
    const geoRegionsEl = document.getElementById('geoRegions');
    if (geoRegionsEl) geoRegionsEl.onchange = updateConfig;
    const useStringUidEl = document.getElementById('useStringUid');
    if (useStringUidEl) useStringUidEl.onchange = handleStringUidToggle;
    const stringUidPrefixEl = document.getElementById('stringUidPrefix');
    if (stringUidPrefixEl) stringUidPrefixEl.onchange = updateConfig;
    const publishAudioEl = document.getElementById('publishAudio');
    if (publishAudioEl) publishAudioEl.onchange = updateConfig;
    const publishCameraEl = document.getElementById('publishCamera');
    if (publishCameraEl) publishCameraEl.onchange = handlePublishCameraChange;
}

// Update configuration from form
function updateConfig() {
    testConfig.appId = document.getElementById('appId').value.trim();
    const appCertEl = document.getElementById('appCertificate');
    testConfig.appCertificate = appCertEl ? appCertEl.value.trim() : '';
    testConfig.hostsCount = parseInt(document.getElementById('hostsCount').value) || 0;
    testConfig.audiencesCount = parseInt(document.getElementById('audiencesCount').value) || 0;
    const hostResolutionEl = document.getElementById('hostResolution');
    testConfig.hostResolution = hostResolutionEl ? hostResolutionEl.value : 'default';
    const maxHostVideosVal = document.getElementById('maxHostVideos')?.value;
    const parsedMaxHostVideos = parseInt(maxHostVideosVal);
    testConfig.maxHostVideos = (maxHostVideosVal === '' || maxHostVideosVal == null || isNaN(parsedMaxHostVideos))
        ? 0
        : Math.max(1, parsedMaxHostVideos);
    const renderHostVideosVal = parseInt(document.getElementById('renderHostVideos')?.value);
    testConfig.renderHostVideos = isNaN(renderHostVideosVal) ? 1 : Math.max(0, renderHostVideosVal);
    testConfig.channelName = document.getElementById('channelName').value;
    testConfig.audienceType = document.getElementById('audienceType').value;
    testConfig.testDuration = parseInt(document.getElementById('testDuration').value);
    const intervalVal = document.getElementById('audienceJoinInterval')?.value;
    const parsedInterval = intervalVal === '' || intervalVal == null ? 0 : parseFloat(intervalVal);
    testConfig.audienceJoinInterval = isNaN(parsedInterval) ? 0 : Math.max(0, parsedInterval);
    const hostPubDurVal = document.getElementById('hostPublishDuration')?.value;
    const parsedPubDur = hostPubDurVal === '' || hostPubDurVal == null ? 0 : parseFloat(hostPubDurVal);
    testConfig.hostPublishDuration = isNaN(parsedPubDur) ? 0 : Math.max(0, parsedPubDur);
    const hostRejoinVal = document.getElementById('hostRejoinInterval')?.value;
    const parsedRejoin = hostRejoinVal === '' || hostRejoinVal == null ? 0 : parseFloat(hostRejoinVal);
    testConfig.hostRejoinInterval = isNaN(parsedRejoin) ? 0 : Math.max(0, parsedRejoin);
    const staggerVal = document.getElementById('hostStaggerOffset')?.value;
    const parsedStagger = staggerVal === '' || staggerVal == null ? 0 : parseFloat(staggerVal);
    testConfig.hostStaggerOffset = isNaN(parsedStagger) ? 0 : Math.max(0, parsedStagger);
    const randomEl = document.getElementById('hostRandomTiming');
    testConfig.hostRandomTiming = randomEl ? randomEl.checked : false;
    function parseNumField(id) {
        const v = document.getElementById(id)?.value;
        const n = v === '' || v == null ? 0 : parseFloat(v);
        return isNaN(n) ? 0 : Math.max(0, n);
    }
    testConfig.hostPublishMax = parseNumField('hostPublishMax');
    testConfig.hostRejoinMax = parseNumField('hostRejoinMax');
    const geoRegionsSelect = document.getElementById('geoRegions');
    if (geoRegionsSelect) {
        const selected = Array.from(geoRegionsSelect.selectedOptions).map(o => o.value);
        // Filter out empty selections
        testConfig.geoRegions = selected.filter(Boolean);
    }
    const useStringUidEl = document.getElementById('useStringUid');
    if (useStringUidEl) {
        testConfig.useStringUid = useStringUidEl.checked;
    }
    const stringUidPrefixEl = document.getElementById('stringUidPrefix');
    if (stringUidPrefixEl) {
        testConfig.stringUidPrefix = stringUidPrefixEl.value.trim();
    }
    const publishAudioEl = document.getElementById('publishAudio');
    if (publishAudioEl) {
        testConfig.publishAudio = publishAudioEl.checked;
    }
    const publishCameraEl = document.getElementById('publishCamera');
    if (publishCameraEl) {
        testConfig.publishCamera = publishCameraEl.checked;
    }
}

// Toggle string UID fields visibility
function handleStringUidToggle() {
    const checked = document.getElementById('useStringUid')?.checked;
    const fields = document.getElementById('stringUidFields');
    if (fields) {
        fields.style.display = checked ? 'block' : 'none';
    }
    updateConfig();
}

// Toggle random timing fields visibility
function handleHostRandomToggle() {
    const checked = document.getElementById('hostRandomTiming')?.checked;
    const fields = document.getElementById('hostRandomFields');
    if (fields) {
        fields.style.display = checked ? 'block' : 'none';
    }
    updateConfig();
}

// Show host resolution selector only when audiences === 0 and hosts > 0
function updateHostResolutionVisibility() {
    const group = document.getElementById('hostResolutionGroup');
    if (!group) return;
    const hostsCount = parseInt(document.getElementById('hostsCount')?.value) || 0;
    const audiencesCount = parseInt(document.getElementById('audiencesCount')?.value) || 0;
    group.style.display = (audiencesCount === 0 && hostsCount > 0) ? 'block' : 'none';
}

function handleCountsChange() {
    updateConfig();
    updateHostResolutionVisibility();
}

// Handle publish camera checkbox change
function handlePublishCameraChange() {
    // Hosts count stays editable: every host publishes camera video in camera mode
    updateConfig();
    updateHostResolutionVisibility();
}

// Start the test
async function startTest() {
    if (testState.isRunning) {
        log('Test is already running');
        return;
    }
    
    updateConfig();
    
    if (!testConfig.appId) {
        log('Please enter an App ID');
        return;
    }
    
    log('Starting test...');
    testState.isRunning = true;
    testState.timeRemaining = testConfig.testDuration;
    
    updateUI();
    updateStatus('Test Running', 'running');
    
    try {
        const totalRequested = (testConfig.hostsCount || 0) + (testConfig.audiencesCount || 0);
        if (totalRequested <= 0) {
            throw new Error('Please configure at least 1 client (host or audience)');
        }

        testState.hostCycleAbort = new AbortController();

        prepareVideoWall();
        await createAndJoinClientsLive();
        
        if (testConfig.publishCamera) {
            createAudienceTable();
            triggerInitialVisibilityCheck();
        }
        
        startTimer();
        
        const total = (testConfig.hostsCount || 0) + (testConfig.audiencesCount || 0);
        const hostCyclingEnabled = testConfig.hostPublishDuration > 0 || testConfig.hostRandomTiming;
        const cycling = hostCyclingEnabled ? ' (hosts cycling)' : '';
        log(`Test started with ${total} clients (hosts: ${testConfig.hostsCount}, audiences: ${testConfig.audiencesCount})${cycling}`);
    } catch (error) {
        log(`Error starting test: ${error.message}`);
        stopTest();
    }
}

// Create and join multiple clients for live broadcasting
async function createAndJoinClientsLive() {
    testState.clients = [];
    // Resume shared AudioContext once while still in the user-gesture chain from Start Test
    if (testConfig.publishAudio) {
        await ensureSynthAudioContext();
    }
    // Start the shared camera up front so hosts don't race to open it
    if (testConfig.publishCamera) {
        await getSharedCameraTrack();
    }
    const channel = testConfig.channelName;
    const latencyLevel = testConfig.audienceType === 'interactive' ? 1 : 2;
    const audienceIntervalMs = (testConfig.audienceJoinInterval || 0) * 1000;
    let audienceRegionIndex = 0;

    // Create hosts
    const hostCycling = testConfig.hostPublishDuration > 0 || testConfig.hostRandomTiming;
    for (let i = 0; i < (testConfig.hostsCount || 0); i++) {
        const clientInfo = await createHostClient(i, channel); // registers itself in testState.clients
        if (hostCycling) {
            const staggerMs = (testConfig.hostStaggerOffset || 0) * 1000 * i;
            const mode = testConfig.hostRandomTiming ? 'random' : 'fixed';
            log(`Host ${i}: starting cycle loop (${mode}, stagger ${staggerMs}ms)`);
            runHostCycleLoop(clientInfo, i, channel, testState.hostCycleAbort.signal, staggerMs)
                .catch(e => log(`Host ${i}: cycle loop unhandled error: ${e.message}`));
        }
    }

    // Create audiences
    for (let i = 0; i < (testConfig.audiencesCount || 0); i++) {
        // Set geofence region for this audience if configured
        const regions = Array.isArray(testConfig.geoRegions) ? testConfig.geoRegions : [];
        if (regions.length > 0) {
            const region = regions[audienceRegionIndex % regions.length];
            try {
                if (region && region !== 'GLOBAL') {
                    AgoraRTC.setArea({ areaCode: region });
                    log(`Audience ${i}: Set geofence region to ${region}`);
                } else {
                    // Reset to global/default
                    AgoraRTC.setArea({ areaCode: 'GLOBAL' });
                    log(`Audience ${i}: Set geofence region to GLOBAL`);
                }
            } catch (e) {
                log(`Audience ${i}: Failed to set region (${region}): ${e.message}`);
            }
            audienceRegionIndex++;
        }

        const clientInfo = await createAudienceClient(i, channel, latencyLevel);
        testState.clients.push(clientInfo);
        if (audienceIntervalMs > 0 && i < (testConfig.audiencesCount - 1)) {
            await sleep(audienceIntervalMs);
        }
    }

    // After creating audiences, reset geofence to GLOBAL so future operations aren't pinned
    try {
        AgoraRTC.setArea({ areaCode: 'GLOBAL' });
        log('Geofence reset to GLOBAL after audience creation');
    } catch (e) {
        log(`Failed to reset geofence to GLOBAL: ${e.message}`);
    }

    log(`Created ${testState.clients.length} clients`);
}

// Create a host client in live mode and publish a track (camera or fake audio)
async function createHostClient(index, channelName) {
    const client = AgoraRTC.createClient({ mode: "live", codec: "vp8" });
    setupClientEventListeners(client, `host-${index}`);
    // Register before joining so remote-user events that fire during join can find this client
    const clientInfo = {
        client,
        index: `host-${index}`,
        hostIndex: index,
        uid: null,
        channelName,
        localTracks: []
    };
    if (testConfig.publishCamera) {
        const panel = createHostPanel(index);
        clientInfo.panelBody = panel.body;
        clientInfo.panelLabel = panel.label;
    }
    testState.clients.push(clientInfo);
    try {
        const uid = testConfig.useStringUid ? getStringUid(index) : null;
        const token = await generateRtcToken(channelName, uid, Role.PUBLISHER);
        await client.join(testConfig.appId, channelName, token, uid);
        await client.setClientRole('host');
        
        let tracksToPublish = [];
        
        if (testConfig.publishAudio) {
            const audioTrack = await createSynthAudioTrack(index);
            tracksToPublish.push(audioTrack);
        }
        if (testConfig.publishCamera) {
            const videoTrack = await createHostCameraTrack();
            tracksToPublish.push(videoTrack);
        }

        if (tracksToPublish.length > 0) {
            await client.publish(tracksToPublish);
        }
        const mediaTypes = [
            testConfig.publishAudio ? 'audio' : null,
            testConfig.publishCamera ? 'video' : null
        ].filter(Boolean).join('+') || 'none';
        log(`Host ${client.uid} joined channel ${channelName} and published ${mediaTypes}`);

        clientInfo.uid = client.uid;
        clientInfo.localTracks = tracksToPublish;
        updateAudienceLabel(clientInfo);
        return clientInfo;
    } catch (error) {
        log(`Error creating host ${index}: ${error.message}`);
        throw error;
    }
}

// Create an audience client in live mode with specified latency
async function createAudienceClient(index, channelName, latencyLevel) {
    const client = AgoraRTC.createClient({ mode: "live", codec: "vp8" });
    setupClientEventListeners(client, `aud-${index}`);
    try {
        const hostsCount = testConfig.hostsCount || 0;
        const uid = testConfig.useStringUid ? getStringUid(hostsCount + index) : null;
        
        const clientInfo = {
            client,
            index: `aud-${index}`,
            audienceIndex: index,
            uid: null, // Will be set after join
            channelName,
            latencyLevel,
            joinState: 'disconnected', // 'disconnected' | 'joining' | 'joined' | 'leaving'
            subscribeState: 'unsubscribed', // 'unsubscribed' | 'subscribing' | 'subscribed'
            desiredUid: uid
        };
        
        // If publishCamera is NOT checked, join immediately (audio-only mode)
        if (!testConfig.publishCamera) {
            const token = await generateRtcToken(channelName, uid, Role.SUBSCRIBER);
            await client.join(testConfig.appId, channelName, token, uid);
            await client.setClientRole('audience', { level: latencyLevel });
            clientInfo.uid = client.uid;
            clientInfo.joinState = 'joined';
            log(`Audience ${client.uid} joined channel ${channelName} (latency level ${latencyLevel})`);
        } else {
            // If publishCamera is checked, don't join yet - visibility will control it
            log(`Audience ${index} created but not joined (visibility-controlled)`);
        }
        
        return clientInfo;
    } catch (error) {
        log(`Error creating audience ${index}: ${error.message}`);
        throw error;
    }
}

async function ensureSynthAudioContext() {
    if (!testState.synthAudioContext) {
        testState.synthAudioContext = new (window.AudioContext || window.webkitAudioContext)();
    }
    if (testState.synthAudioContext.state === 'suspended') {
        await testState.synthAudioContext.resume();
        log('Synth AudioContext resumed (shared by all hosts)');
    }
    return testState.synthAudioContext;
}

// Create a synthesized audio track so hosts can publish without mic permissions
async function createSynthAudioTrack(hostIndex = 0) {
    const audioContext = await ensureSynthAudioContext();
    const oscillator = audioContext.createOscillator();
    const gainNode = audioContext.createGain();
    gainNode.gain.value = 0.15;
    oscillator.type = 'sine';
    oscillator.frequency.value = 440 + (hostIndex % 24) * 20;
    oscillator.connect(gainNode);
    const dest = audioContext.createMediaStreamDestination();
    gainNode.connect(dest);
    oscillator.start();
    const track = await AgoraRTC.createCustomAudioTrack({ mediaStreamTrack: dest.stream.getAudioTracks()[0] });
    const origClose = track.close.bind(track);
    track.close = function () {
        try {
            oscillator.stop();
        } catch (e) { /* already stopped */ }
        try {
            oscillator.disconnect();
            gainNode.disconnect();
        } catch (e) { /* ignore */ }
        return origClose();
    };
    return track;
}

// Cancellable sleep that rejects when the signal is aborted
function cancellableSleep(ms, signal) {
    return new Promise((resolve, reject) => {
        if (signal.aborted) return reject(new DOMException('Aborted', 'AbortError'));
        const timer = setTimeout(resolve, ms);
        signal.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(new DOMException('Aborted', 'AbortError'));
        }, { once: true });
    });
}

function getRandomInRange(min, max) {
    return min + Math.random() * (max - min);
}

function getCyclePublishMs() {
    const minS = testConfig.hostPublishDuration || 0;
    if (testConfig.hostRandomTiming && testConfig.hostPublishMax > minS) {
        return getRandomInRange(minS, testConfig.hostPublishMax) * 1000;
    }
    return minS * 1000;
}

function getCycleRejoinMs() {
    const minS = testConfig.hostRejoinInterval || 0;
    if (testConfig.hostRandomTiming && testConfig.hostRejoinMax > minS) {
        return getRandomInRange(minS, testConfig.hostRejoinMax) * 1000;
    }
    return minS * 1000;
}

// Host cycling loop: join -> publish -> wait publishDuration -> leave -> wait rejoinInterval -> repeat
async function runHostCycleLoop(clientInfo, hostIndex, channelName, signal, staggerMs) {
    let cycleCount = 0;

    try {
        // Stagger: delay this host's first cycle
        if (staggerMs > 0) {
            log(`Host ${hostIndex}: stagger waiting ${staggerMs}ms before first cycle...`);
            await cancellableSleep(staggerMs, signal);
        }

        // First cycle: already joined, just wait for the publish duration then leave
        const firstPublishMs = getCyclePublishMs();
        log(`Host ${hostIndex}: publishing for ${(firstPublishMs / 1000).toFixed(1)}s...`);
        await cancellableSleep(firstPublishMs, signal);

        while (!signal.aborted) {
            // Leave
            try {
                if (clientInfo.localTracks) {
                    for (const track of clientInfo.localTracks) {
                        track.close();
                    }
                    clientInfo.localTracks = [];
                }
                clearAllHostVideos(clientInfo);
                await clientInfo.client.leave();
                cycleCount++;
                log(`Host ${hostIndex}: left channel (cycle ${cycleCount})`);
            } catch (e) {
                if (signal.aborted) break;
                log(`Host ${hostIndex}: error leaving: ${e.message}`);
            }

            // Wait before rejoining
            const rejoinMs = getCycleRejoinMs();
            if (rejoinMs > 0) {
                log(`Host ${hostIndex}: waiting ${(rejoinMs / 1000).toFixed(1)}s before rejoin...`);
                await cancellableSleep(rejoinMs, signal);
            }

            if (signal.aborted) break;

            // Rejoin and publish
            try {
                const uid = testConfig.useStringUid ? getStringUid(hostIndex) : null;
                const token = await generateRtcToken(channelName, uid, Role.PUBLISHER);
                await clientInfo.client.join(testConfig.appId, channelName, token, uid);
                await clientInfo.client.setClientRole('host');
                const tracks = [];
                if (testConfig.publishAudio) {
                    tracks.push(await createSynthAudioTrack(hostIndex));
                }
                if (testConfig.publishCamera) {
                    tracks.push(await createHostCameraTrack());
                }
                if (tracks.length > 0) {
                    await clientInfo.client.publish(tracks);
                }
                clientInfo.localTracks = tracks;
                clientInfo.uid = clientInfo.client.uid;
                log(`Host ${clientInfo.client.uid}: rejoined and published (cycle ${cycleCount + 1})`);
            } catch (e) {
                if (signal.aborted) break;
                log(`Host ${hostIndex}: error rejoining: ${e.message}`);
                break;
            }

            // Stay connected for publishDuration
            const publishMs = getCyclePublishMs();
            log(`Host ${hostIndex}: publishing for ${(publishMs / 1000).toFixed(1)}s...`);
            await cancellableSleep(publishMs, signal);
        }
    } catch (e) {
        if (e.name === 'AbortError') {
            log(`Host ${hostIndex}: cycle loop aborted (test stopped)`);
        } else {
            log(`Host ${hostIndex}: cycle loop error: ${e.message}`);
        }
    }
    log(`Host ${hostIndex}: cycle loop finished (${cycleCount} complete cycles)`);
}

// Setup event listeners for a specific client
function setupClientEventListeners(client, index) {
    client.on("user-published", async (user, mediaType) => {
        try {
            const clientInfo = testState.clients.find(c => c.client === client);
            const isAudience = !!clientInfo && clientInfo.audienceIndex !== undefined;

            if (mediaType === 'video') {
                if (!clientInfo || !testConfig.publishCamera) return;

                if (!isAudience) {
                    // Hosts subscribe to other hosts' video (load test); rendering is limited per host
                    await subscribeHostVideo(clientInfo, user);
                    return;
                }

                // Audiences in camera mode only subscribe to video while fully visible
                const cell = testState.audienceCells[clientInfo.audienceIndex];
                if (cell && cell.classList.contains('visible-full')) {
                    await subscribeHostVideo(clientInfo, user);
                } else {
                    log(`Client ${index}: Skipping subscription to ${mediaType} (not fully visible)`);
                }
                return;
            }

            if (mediaType === 'audio') {
                // Subscribe to audio but keep it muted (volume 0)
                await client.subscribe(user, 'audio');
                if (user.audioTrack) {
                    user.audioTrack.play();
                    user.audioTrack.setVolume(0);
                }
                log(`Client ${index}: Subscribed to remote user ${user.uid} audio (muted)`);
            }
        } catch (error) {
            log(`Client ${index}: Error subscribing to user ${user.uid}: ${error.message}`);
        }
    });
    
    client.on("user-unpublished", (user, mediaType) => {
        log(`Client ${index}: Remote user ${user.uid} unpublished ${mediaType || 'track'}`);
        const clientInfo = testState.clients.find(c => c.client === client);
        if (clientInfo && mediaType === 'video') {
            removeHostVideo(clientInfo, user.uid, true);
        }
    });

    client.on("user-left", (user) => {
        const clientInfo = testState.clients.find(c => c.client === client);
        if (clientInfo) {
            removeHostVideo(clientInfo, user.uid, false);
        }
    });
    
    client.on("connection-state-change", (cur, prev, reason) => {
        log(`Client ${index}: Connection state changed to ${cur} from ${prev} (${reason})`);
    });
    
    client.on("peerconnection-state-change", (curState, revState) => {
        log(`Client ${index}: PeerConnection state changed to ${curState} from ${revState}`);
    });
    
    client.on("exception", (error) => {
        log(`Client ${index}: Exception occurred: ${error.message}`);
    });
}

// For broadcasting test we are audio-only to simplify autoplay and permissions.

// Create the audience table with visibility-based color coding
function createAudienceTable() {
    const videoContainer = document.getElementById('videoContainer');
    
    const audienceCount = testConfig.audiencesCount || 0;
    if (audienceCount === 0) {
        return; // No audience clients to display
    }
    
    // Create table container. In camera mode each audience is a full-width row holding its host video tiles.
    // (The container is prepared by prepareVideoWall() before clients join.)
    const table = document.createElement('div');
    table.className = testConfig.publishCamera ? 'audience-table audience-table-wall' : 'audience-table';
    
    // Create cells for each audience client
    for (let i = 0; i < audienceCount; i++) {
        const cell = document.createElement('div');
        cell.className = testConfig.publishCamera
            ? 'audience-cell host-wall visible-none'
            : 'audience-cell visible-none';
        cell.dataset.index = i;
        const label = document.createElement('span');
        label.className = 'audience-label';
        label.textContent = `Audience ${i}`;
        cell.appendChild(label);
        table.appendChild(cell);
        testState.audienceCells.push(cell);
    }
    
    videoContainer.appendChild(table);
    
    // Setup Intersection Observer to track visibility
    setupVisibilityObserver();
    
    log(`Created audience table with ${audienceCount} cells (${Math.ceil(audienceCount / 2)} rows)`);
}

// Setup Intersection Observer to detect when cells are visible
function setupVisibilityObserver() {
    // Clean up existing observer if any
    if (testState.intersectionObserver) {
        testState.intersectionObserver.disconnect();
    }
    
    const options = {
        root: document.getElementById('videoContainer'),
        rootMargin: '0px',
        threshold: [0, 0.1, 0.5, 0.9, 1.0] // Multiple thresholds for granular detection
    };
    
    testState.intersectionObserver = new IntersectionObserver((entries) => {
        entries.forEach(entry => {
            const cell = entry.target;
            const audienceIndex = parseInt(cell.dataset.index);
            
            // Remove all visibility classes
            cell.classList.remove('visible-full', 'visible-partial', 'visible-none');
            
            // Determine visibility state and update client accordingly
            if (entry.intersectionRatio >= 1.0) {
                // Fully visible - should be joined AND subscribed
                cell.classList.add('visible-full');
                handleAudienceVisibilityChange(audienceIndex, 'full');
            } else if (entry.intersectionRatio > 0) {
                // Partially visible - should be joined but not subscribed
                cell.classList.add('visible-partial');
                handleAudienceVisibilityChange(audienceIndex, 'partial');
            } else {
                // Not visible - should be disconnected
                cell.classList.add('visible-none');
                handleAudienceVisibilityChange(audienceIndex, 'none');
            }
        });
    }, options);
    
    // Observe all audience cells
    testState.audienceCells.forEach(cell => {
        testState.intersectionObserver.observe(cell);
    });
}

// Trigger initial visibility check for all cells
function triggerInitialVisibilityCheck() {
    // Give the DOM a moment to settle, then manually check visibility for all cells
    setTimeout(() => {
        const container = document.getElementById('videoContainer');
        if (!container) return;
        
        testState.audienceCells.forEach((cell, index) => {
            const rect = cell.getBoundingClientRect();
            const containerRect = container.getBoundingClientRect();
            
            // Calculate intersection ratio manually
            const cellTop = rect.top;
            const cellBottom = rect.bottom;
            const containerTop = containerRect.top;
            const containerBottom = containerRect.bottom;
            
            if (cellBottom <= containerTop || cellTop >= containerBottom) {
                // Not visible
                cell.classList.remove('visible-full', 'visible-partial');
                cell.classList.add('visible-none');
            } else if (cellTop >= containerTop && cellBottom <= containerBottom) {
                // Fully visible
                cell.classList.remove('visible-partial', 'visible-none');
                cell.classList.add('visible-full');
                handleAudienceVisibilityChange(index, 'full');
            } else {
                // Partially visible
                cell.classList.remove('visible-full', 'visible-none');
                cell.classList.add('visible-partial');
                handleAudienceVisibilityChange(index, 'partial');
            }
        });
        
        log('Initial visibility check completed');
    }, 100);
}

// Handle audience client state changes based on visibility
async function handleAudienceVisibilityChange(audienceIndex, visibility) {
    // Find the client info for this audience
    const clientInfo = testState.clients.find(c => c.audienceIndex === audienceIndex);
    if (!clientInfo) {
        return; // Client not found
    }
    
    try {
        if (visibility === 'full') {
            // Fully visible - ensure joined and subscribed
            await ensureAudienceJoined(clientInfo);
            await ensureAudienceSubscribed(clientInfo);
        } else if (visibility === 'partial') {
            // Partially visible - ensure joined but unsubscribe
            await ensureAudienceJoined(clientInfo);
            await ensureAudienceUnsubscribed(clientInfo);
        } else {
            // Not visible - ensure left the channel
            await ensureAudienceLeft(clientInfo);
        }
    } catch (error) {
        log(`Error handling visibility change for audience ${audienceIndex}: ${error.message}`);
    }
}

// Ensure an audience client has joined the channel
async function ensureAudienceJoined(clientInfo) {
    if (clientInfo.joinState === 'joined' || clientInfo.joinState === 'joining') {
        return; // Already joined or joining
    }
    
    try {
        clientInfo.joinState = 'joining';
        const token = await generateRtcToken(clientInfo.channelName, clientInfo.desiredUid, Role.SUBSCRIBER);
        await clientInfo.client.join(
            testConfig.appId,
            clientInfo.channelName,
            token,
            clientInfo.desiredUid,
            { autoSubscribe: true }
        );
        await clientInfo.client.setClientRole('audience', { level: clientInfo.latencyLevel });
        clientInfo.uid = clientInfo.client.uid;
        clientInfo.joinState = 'joined';
        log(`Audience ${clientInfo.audienceIndex} (UID: ${clientInfo.uid}) joined channel`);
    } catch (error) {
        clientInfo.joinState = 'disconnected';
        log(`Error joining audience ${clientInfo.audienceIndex}: ${error.message}`);
        throw error;
    }
}

// Ensure an audience client has left the channel
async function ensureAudienceLeft(clientInfo) {
    if (clientInfo.joinState === 'disconnected' || clientInfo.joinState === 'leaving') {
        return; // Already disconnected or leaving
    }
    
    try {
        clientInfo.joinState = 'leaving';
        clearAllHostVideos(clientInfo);
        await clientInfo.client.leave();
        clientInfo.joinState = 'disconnected';
        clientInfo.subscribeState = 'unsubscribed';
        log(`Audience ${clientInfo.audienceIndex} left channel`);
    } catch (error) {
        clientInfo.joinState = 'disconnected';
        log(`Error leaving audience ${clientInfo.audienceIndex}: ${error.message}`);
        throw error;
    }
}

// Ensure an audience client is subscribed to remote host video (up to maxHostVideos)
async function ensureAudienceSubscribed(clientInfo) {
    try {
        for (const user of clientInfo.client.remoteUsers) {
            if (user.hasVideo) {
                await subscribeHostVideo(clientInfo, user);
            }
        }
        clientInfo.subscribeState = 'subscribed';
    } catch (error) {
        log(`Error subscribing audience ${clientInfo.audienceIndex}: ${error.message}`);
    }
}

// Subscribe one audience to one host's video. Every host (up to the subscribe limit) is subscribed,
// but only the first `renderHostVideos` of them get a tile in the audience cell.
async function subscribeHostVideo(clientInfo, user) {
    if (!clientInfo.hostSubs) clientInfo.hostSubs = new Map();
    const key = String(user.uid);
    if (clientInfo.hostSubs.has(key)) return; // already subscribed or in progress

    if (!getTileContainer(clientInfo)) return;

    const subLimit = testConfig.maxHostVideos || 0; // 0 = subscribe to all
    if (subLimit > 0 && clientInfo.hostSubs.size >= subLimit) {
        if (!clientInfo.capLogged) {
            clientInfo.capLogged = true;
            log(`Audience ${clientInfo.audienceIndex}: reached subscribe limit (${subLimit}), ignoring others`);
        }
        return;
    }

    // Reserve the slot before awaiting so concurrent events don't double-subscribe
    clientInfo.hostSubs.set(key, { tile: null, subscribed: false });
    try {
        await clientInfo.client.subscribe(user, 'video');
    } catch (error) {
        clientInfo.hostSubs.delete(key);
        throw error;
    }
    if (!clientInfo.hostSubs.has(key)) {
        // Host was removed while subscribing
        clientInfo.client.unsubscribe(user, 'video').catch(() => { /* ignore */ });
        return;
    }
    if (!user.videoTrack) {
        clientInfo.hostSubs.delete(key); // host unpublished while subscribing
        return;
    }

    clientInfo.hostSubs.get(key).subscribed = true;
    clientInfo.subscribeState = 'subscribed';
    renderPendingHosts(clientInfo);
    updateAudienceLabel(clientInfo);
    log(`Audience ${clientInfo.audienceIndex}: subscribed to host ${key} video (${clientInfo.hostSubs.size} subscribed, ${countRenderedHosts(clientInfo)} rendered)`);
}

function countRenderedHosts(clientInfo) {
    if (!clientInfo || !clientInfo.hostSubs) return 0;
    let n = 0;
    for (const entry of clientInfo.hostSubs.values()) {
        if (entry.tile) n++;
    }
    return n;
}

// Fill free render slots with subscribed hosts that don't have a tile yet
function renderPendingHosts(clientInfo) {
    const container = getTileContainer(clientInfo);
    if (!container || !clientInfo.hostSubs) return;
    const renderLimit = testConfig.renderHostVideos;
    let rendered = countRenderedHosts(clientInfo);

    for (const [key, entry] of clientInfo.hostSubs) {
        if (rendered >= renderLimit) break;
        if (!entry.subscribed || entry.tile) continue;
        const user = clientInfo.client.remoteUsers.find(u => String(u.uid) === key);
        if (!user || !user.videoTrack) continue;

        const tile = document.createElement('div');
        tile.className = 'host-tile';
        tile.dataset.uid = key;
        const tag = document.createElement('span');
        tag.className = 'host-tile-label';
        tag.textContent = key;
        tile.appendChild(tag);
        container.appendChild(tile);
        user.videoTrack.play(tile);

        entry.tile = tile;
        rendered++;
    }
}

// Drop one host: remove its tile, optionally unsubscribe, and promote a waiting host into the freed slot
function removeHostVideo(clientInfo, uid, unsubscribe, promote = true) {
    if (!clientInfo || !clientInfo.hostSubs) return;
    const key = String(uid);
    const entry = clientInfo.hostSubs.get(key);
    if (!entry) return;

    clientInfo.hostSubs.delete(key);
    if (entry.tile) entry.tile.remove();

    const user = clientInfo.client.remoteUsers.find(u => String(u.uid) === key);
    if (unsubscribe && user) {
        if (user.videoTrack) {
            try { user.videoTrack.stop(); } catch (e) { /* ignore */ }
        }
        clientInfo.client.unsubscribe(user, 'video').catch(() => { /* host already gone */ });
    }

    if (promote) renderPendingHosts(clientInfo);
    updateAudienceLabel(clientInfo);
}

// Drop all hosts for an audience (used when going partial/none/leaving)
function clearAllHostVideos(clientInfo, unsubscribe = false) {
    if (!clientInfo || !clientInfo.hostSubs) return;
    for (const key of Array.from(clientInfo.hostSubs.keys())) {
        removeHostVideo(clientInfo, key, unsubscribe, false);
    }
    clientInfo.capLogged = false;
}

// Audiences render into their cell; hosts render into their own panel in the host wall
function getTileContainer(clientInfo) {
    if (clientInfo.audienceIndex !== undefined) {
        return testState.audienceCells[clientInfo.audienceIndex] || null;
    }
    return clientInfo.panelBody || null;
}

function getLabelElement(clientInfo) {
    if (clientInfo.audienceIndex !== undefined) {
        const cell = testState.audienceCells[clientInfo.audienceIndex];
        return cell ? cell.querySelector('.audience-label') : null;
    }
    return clientInfo.panelLabel || null;
}

function updateAudienceLabel(clientInfo) {
    const label = getLabelElement(clientInfo);
    if (!label) return;
    const base = clientInfo.audienceIndex !== undefined
        ? `Audience ${clientInfo.audienceIndex}`
        : `Host ${clientInfo.hostIndex}`;
    const subscribed = clientInfo.hostSubs ? clientInfo.hostSubs.size : 0;
    const rendered = countRenderedHosts(clientInfo);
    label.textContent = testConfig.publishCamera
        ? `${base} (subscribed ${subscribed}, rendering ${rendered})`
        : base;
}

// Create the host wall (one panel per host) before clients join, in camera mode
function prepareVideoWall() {
    const videoContainer = document.getElementById('videoContainer');
    videoContainer.innerHTML = '';
    testState.audienceCells = [];
    if (testConfig.publishCamera) {
        const wall = document.createElement('div');
        wall.id = 'hostWall';
        wall.className = 'host-wall-grid';
        videoContainer.appendChild(wall);
    }
}

function createHostPanel(index) {
    const wall = document.getElementById('hostWall');
    if (!wall) return { body: null, label: null };
    const panel = document.createElement('div');
    panel.className = 'host-panel';
    const label = document.createElement('span');
    label.className = 'host-panel-label';
    label.textContent = `Host ${index}`;
    const body = document.createElement('div');
    body.className = 'host-panel-body';
    panel.appendChild(label);
    panel.appendChild(body);
    wall.appendChild(panel);
    return { body, label };
}

// Ensure an audience client is unsubscribed from all remote host video (audio stays subscribed, muted)
async function ensureAudienceUnsubscribed(clientInfo) {
    if (clientInfo.subscribeState === 'unsubscribed') {
        return; // Already unsubscribed
    }
    
    try {
        clearAllHostVideos(clientInfo, true);
        clientInfo.subscribeState = 'unsubscribed';
    } catch (error) {
        log(`Error unsubscribing audience ${clientInfo.audienceIndex}: ${error.message}`);
    }
}

// Update PC counter display
function updatePCCounterDisplay() {
    const pcCountElement = document.getElementById('pcCount');
    if (pcCountElement) {
        pcCountElement.textContent = pcCounter;
    }
}

// Start the test timer
function startTimer() {
    const timerElement = document.getElementById('timer');
    const timeRemainingElement = document.getElementById('timeRemaining');
    const pcCounterElement = document.getElementById('pcCounter');
    
    if (!timerElement || !timeRemainingElement) {
        log('Warning: Timer elements not found in DOM');
        return;
    }
    
    // Initialize the display with the current time remaining
    timeRemainingElement.textContent = testState.timeRemaining;
    // Make sure timer is visible
    timerElement.style.display = 'block';
    timerElement.style.visibility = 'visible';
    timerElement.style.opacity = '1';
    timerElement.removeAttribute('hidden');
    
    // Show and initialize PC counter
    if (pcCounterElement) {
        pcCounterElement.style.display = 'block';
        pcCounterElement.style.visibility = 'visible';
        pcCounterElement.style.opacity = '1';
        pcCounterElement.removeAttribute('hidden');
        updatePCCounterDisplay();
    }
    
    log(`Timer started: ${testState.timeRemaining} seconds remaining`);
    
    testState.testTimer = setInterval(() => {
        testState.timeRemaining--;
        timeRemainingElement.textContent = testState.timeRemaining;
        
        if (testState.timeRemaining <= 0) {
            log('Test duration completed, stopping test...');
            stopTest();
        }
    }, 1000);
}

// Stop the test
async function stopTest() {
    if (!testState.isRunning) {
        return;
    }
    
    log('Stopping test...');
    testState.isRunning = false;

    // Abort host cycling loops
    if (testState.hostCycleAbort) {
        testState.hostCycleAbort.abort();
        testState.hostCycleAbort = null;
    }
    
    // Clear timer
    if (testState.testTimer) {
        clearInterval(testState.testTimer);
        testState.testTimer = null;
    }
    
    const timerElement = document.getElementById('timer');
    if (timerElement) {
        timerElement.style.display = 'none';
    }
    
    // Hide PC counter
    const pcCounterElement = document.getElementById('pcCounter');
    if (pcCounterElement) {
        pcCounterElement.style.display = 'none';
    }
    
    // Leave all channels and clean up tracks
    for (let i = 0; i < testState.clients.length; i++) {
        try {
            const clientInfo = testState.clients[i];
            if (clientInfo.localTracks && Array.isArray(clientInfo.localTracks)) {
                for (const track of clientInfo.localTracks) {
                    try {
                        track.close();
                    } catch (trackError) {
                        log(`Client ${clientInfo.index}: Error closing track: ${trackError.message}`);
                    }
                }
            }
            await clientInfo.client.leave();
            log(`Client ${clientInfo.index} left channel ${clientInfo.channelName}`);
            await clientInfo.client.removeAllListeners();
        } catch (error) {
            log(`Error leaving client ${clientInfo.index}: ${error.message}`);
        }
    }
    
    // Clean up Intersection Observer
    if (testState.intersectionObserver) {
        testState.intersectionObserver.disconnect();
        testState.intersectionObserver = null;
    }
    
    // Clear video containers
    const videoContainer = document.getElementById('videoContainer');
    videoContainer.innerHTML = '';
    
    // Clear audience cells array
    testState.audienceCells = [];
    
    // Clear clients array
    testState.clients = [];

    if (testState.sharedCameraTrack) {
        try {
            testState.sharedCameraTrack.close();
        } catch (e) {
            log(`Shared camera close: ${e.message}`);
        }
        testState.sharedCameraTrack = null;
        testState.sharedCameraPromise = null;
        log('Shared camera released');
    }

    if (testState.synthAudioContext) {
        try {
            await testState.synthAudioContext.close();
            log('Synth AudioContext closed');
        } catch (e) {
            log(`Synth AudioContext close: ${e.message}`);
        }
        testState.synthAudioContext = null;
    }

    //reset PeerConnection counter
    pcCounter = 0;
    
    updateUI();
    updateStatus('Test Stopped', 'stopped');
    log('Test stopped successfully');

    // Ensure geofence is reset to global after test stops
    try {
        AgoraRTC.setArea({ areaCode: 'GLOBAL' });
        log('Geofence reset to GLOBAL');
    } catch (e) {
        log(`Failed to reset geofence to GLOBAL: ${e.message}`);
    }
}

// Update UI state
function updateUI() {
    const startButton = document.getElementById('startTest');
    const stopButton = document.getElementById('stopTest');
    
    if (testState.isRunning) {
        startButton.disabled = true;
        stopButton.disabled = false;
    } else {
        startButton.disabled = false;
        stopButton.disabled = true;
    }
}

// Update status display
function updateStatus(message, className) {
    const statusElement = document.getElementById('testStatus');
    statusElement.textContent = message;
    statusElement.className = `status ${className}`;
}

// Clear log
function clearLog() {
    document.getElementById('log').innerHTML = '';
}

// Logging function
function log(message) {
    const timestamp = new Date().toLocaleTimeString();
    const logElement = document.getElementById('log');
    const logEntry = document.createElement('div');
    logEntry.textContent = `[${timestamp}] ${message}`;
    logElement.appendChild(logEntry);
    logElement.scrollTop = logElement.scrollHeight;
    console.log(message);
}

// Initialize the testing client when page loads
window.onload = function() {
    initializeTestingClient();
};