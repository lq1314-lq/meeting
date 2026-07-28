// Stage-2 mediasoup demo client.
//
// Adds on top of stage 1:
//   - Simulcast: camera published with 3 spatial layers
//   - Screen share: getDisplayMedia -> separate producer/tile
//   - Active speaker: green border driven by server `activeSpeaker`
//   - Text chat: side panel over the signaling channel
//
// Flow (matches server/src/index.js):
//   connect WS -> `welcome` {peerId, routerRtpCapabilities, peers}
//   load Device -> getUserMedia -> create send+recv transports
//   getProducers -> consume existing -> produce local cam+mic
//   `newProducer` notification -> consume the new stream
import { Device } from 'mediasoup-client';
import type { types as msTypes } from 'mediasoup-client';
import { Signaling } from './signaling.js';

// Same-origin ws:// URL — Vite proxies /ws to the mediasoup server in dev.
const WS_URL = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`;

// Simulcast encodings for the camera (low -> high). The SFU receives all three
// and forwards the layer that fits each consumer.
const CAM_ENCODINGS: RTCRtpEncodingParameters[] = [
  { rid: 'r0', maxBitrate: 150000, scaleResolutionDownBy: 4 },
  { rid: 'r1', maxBitrate: 500000, scaleResolutionDownBy: 2 },
  { rid: 'r2', maxBitrate: 1500000, scaleResolutionDownBy: 1 },
];

// --- DOM ---
const nameInput = document.getElementById('name') as HTMLInputElement;
const joinBtn = document.getElementById('joinBtn') as HTMLButtonElement;
const camBtn = document.getElementById('camBtn') as HTMLButtonElement;
const micBtn = document.getElementById('micBtn') as HTMLButtonElement;
const screenBtn = document.getElementById('screenBtn') as HTMLButtonElement;
const statusEl = document.getElementById('status') as HTMLSpanElement;
const grid = document.getElementById('grid') as HTMLDivElement;
const chatLog = document.getElementById('chatLog') as HTMLDivElement;
const chatInput = document.getElementById('chatInput') as HTMLInputElement;
const chatSend = document.getElementById('chatSend') as HTMLButtonElement;

nameInput.value = 'user-' + Math.floor(Math.random() * 1000);

// --- state ---
let device: Device;
let myPeerId = '';
let sendTransport: msTypes.Transport;
let recvTransport: msTypes.Transport;
let localStream: MediaStream;
let camProducer: msTypes.Producer | undefined;
let micProducer: msTypes.Producer | undefined;
let screenProducer: msTypes.Producer | undefined;
let screenStream: MediaStream | undefined;

// producerId -> { peerId, mediaType } learned from getProducers / newProducer.
const producerInfo = new Map<string, { peerId: string; mediaType: string }>();
const peerLabels = new Map<string, string>();

// Resolves once the `welcome` message arrives, so join() can await it.
let onWelcome: (data: any) => void;
const welcomePromise = new Promise<any>((resolve) => {
  onWelcome = resolve;
});

const signaling = new Signaling(handleNotification);

function setStatus(text: string): void {
  statusEl.textContent = text;
}

joinBtn.onclick = join;
camBtn.onclick = toggleCam;
micBtn.onclick = toggleMic;
screenBtn.onclick = toggleScreen;
chatSend.onclick = sendChat;
chatInput.onkeydown = (e) => {
  if (e.key === 'Enter') sendChat();
};

async function join(): Promise<void> {
  joinBtn.disabled = true;
  setStatus('连接中…');

  try {
    await signaling.connect(WS_URL);

    // 1. Wait for the server greeting: peerId + router capabilities + roster.
    const welcome = await welcomePromise;
    myPeerId = welcome.peerId;

    // 2. Load a mediasoup Device with the router's RTP capabilities.
    device = new Device();
    await device.load({ routerRtpCapabilities: welcome.routerRtpCapabilities });

    await signaling.request('setDisplayName', { displayName: nameInput.value });

    // 3. Capture local camera + mic, degrading gracefully. Machines without a
    //    webcam (or with a blocked one) should still join with mic only, or
    //    even view-only. We probe which devices exist, then request only those,
    //    and fall back to audio-only if the combined request fails.
    localStream = await captureLocalMedia();
    if (localStream.getTracks().length > 0) {
      addTile('local-cam', nameInput.value + ' (我)', localStream, true, 'cam');
    }

    // 4. Create send + recv transports.
    await createSendTransport();
    await createRecvTransport();

    // 5. Consume everything already being produced in the room.
    const existing = await signaling.request('getProducers');
    for (const p of existing) {
      producerInfo.set(p.producerId, { peerId: p.peerId, mediaType: p.mediaType });
      await consume(p.producerId);
    }

    // 6. Publish local tracks. Camera uses simulcast encodings.
    const videoTrack = localStream.getVideoTracks()[0];
    const audioTrack = localStream.getAudioTracks()[0];
    if (videoTrack) {
      camProducer = await sendTransport.produce({
        track: videoTrack,
        encodings: CAM_ENCODINGS,
        codecOptions: { videoGoogleStartBitrate: 1000 },
        appData: { mediaType: 'cam' },
      });
    }
    if (audioTrack) {
      micProducer = await sendTransport.produce({
        track: audioTrack,
        appData: { mediaType: 'mic' },
      });
    }

    // Only enable a device's toggle if we actually captured that track.
    camBtn.disabled = !camProducer;
    micBtn.disabled = !micProducer;
    screenBtn.disabled = false; // screen share works even without cam/mic
    chatInput.disabled = false;
    chatSend.disabled = false;
    // Keep the view-only status if capture produced nothing.
    if (camProducer || micProducer) setStatus('已连接');
  } catch (err) {
    console.error(err);
    setStatus('失败: ' + (err as Error).message);
    joinBtn.disabled = false;
  }
}

// Capture local media, tolerant of missing/blocked devices. Returns a stream
// that may contain video+audio, audio only, or no tracks at all (view-only).
async function captureLocalMedia(): Promise<MediaStream> {
  // Probe which kinds of input devices exist. (Labels are empty until a
  // permission is granted, but kinds are enough to decide what to request.)
  let hasCam = true;
  let hasMic = true;
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    hasCam = devices.some((d) => d.kind === 'videoinput');
    hasMic = devices.some((d) => d.kind === 'audioinput');
  } catch {
    // If enumeration fails, fall through and just try getUserMedia.
  }

  const videoConstraint = hasCam
    ? { width: { ideal: 1280 }, height: { ideal: 720 } }
    : false;

  // Try the best combo first, then progressively degrade.
  const attempts: MediaStreamConstraints[] = [];
  if (videoConstraint && hasMic) attempts.push({ video: videoConstraint, audio: true });
  if (videoConstraint) attempts.push({ video: videoConstraint, audio: false });
  if (hasMic) attempts.push({ video: false, audio: true });

  for (const constraints of attempts) {
    try {
      return await navigator.mediaDevices.getUserMedia(constraints);
    } catch (err) {
      // NotFoundError / NotReadableError / NotAllowedError — try the next combo.
      console.warn('getUserMedia failed for', constraints, (err as Error).name);
    }
  }

  // Nothing worked: join view-only. User can still see/hear others and chat.
  const kind = !hasCam && !hasMic ? '无摄像头/麦克风' : '设备不可用';
  setStatus(`已连接（纯观看 — ${kind}）`);
  return new MediaStream();
}

async function createSendTransport(): Promise<void> {
  const params = await signaling.request('createWebRtcTransport', {
    direction: 'send',
  });
  sendTransport = device.createSendTransport(params);

  sendTransport.on('connect', ({ dtlsParameters }, callback, errback) => {
    signaling
      .request('connectTransport', { transportId: sendTransport.id, dtlsParameters })
      .then(() => callback())
      .catch((e) => errback(e as Error));
  });

  // Relay rtpParameters to the server and return the server-assigned id.
  sendTransport.on('produce', ({ kind, rtpParameters, appData }, callback, errback) => {
    signaling
      .request('produce', {
        transportId: sendTransport.id,
        kind,
        rtpParameters,
        appData,
      })
      .then(({ id }) => callback({ id }))
      .catch((e) => errback(e as Error));
  });
}

async function createRecvTransport(): Promise<void> {
  const params = await signaling.request('createWebRtcTransport', {
    direction: 'recv',
  });
  recvTransport = device.createRecvTransport(params);

  recvTransport.on('connect', ({ dtlsParameters }, callback, errback) => {
    signaling
      .request('connectTransport', { transportId: recvTransport.id, dtlsParameters })
      .then(() => callback())
      .catch((e) => errback(e as Error));
  });
}

// Ask the server to consume a producer, build the Consumer, attach its track
// to the right tile (grouped by peer + media type).
async function consume(producerId: string): Promise<void> {
  const info = producerInfo.get(producerId);
  if (!info) return; // we don't know who owns it yet
  if (info.peerId === myPeerId) return; // never consume our own producers

  const data = await signaling.request('consume', {
    transportId: recvTransport.id,
    producerId,
    rtpCapabilities: device.rtpCapabilities,
  });

  const consumer = await recvTransport.consume({
    id: data.id,
    producerId: data.producerId,
    kind: data.kind,
    rtpParameters: data.rtpParameters,
  });

  // Screen share gets its own tile; camera video + mic audio share one tile.
  const isScreen = info.mediaType === 'screen';
  const tileId = `peer-${info.peerId}-${isScreen ? 'screen' : 'cam'}`;
  let stream = getTileStream(tileId);
  if (!stream) {
    stream = new MediaStream();
    const base = peerLabels.get(info.peerId) || info.peerId.slice(0, 8);
    addTile(tileId, isScreen ? base + ' 的屏幕' : base, stream, false, isScreen ? 'screen' : 'cam');
  }
  stream.addTrack(consumer.track);
  refreshTile(tileId);

  await signaling.request('resumeConsumer', { consumerId: data.id });
}

function handleNotification(action: string, data: any): void {
  switch (action) {
    case 'welcome':
      for (const p of data.peers || []) peerLabels.set(p.peerId, p.displayName);
      onWelcome(data);
      break;
    case 'peerJoined':
      peerLabels.set(data.peerId, data.displayName);
      setStatus(`已连接 — ${data.displayName} 加入`);
      addSystemMessage(`${data.displayName} 加入了会议`);
      break;
    case 'peerUpdated':
      peerLabels.set(data.peerId, data.displayName);
      updateTileLabel(`peer-${data.peerId}-cam`, data.displayName);
      break;
    case 'newProducer':
      producerInfo.set(data.producerId, {
        peerId: data.peerId,
        mediaType: data.mediaType,
      });
      if (recvTransport) consume(data.producerId).catch(console.error);
      break;
    case 'producerClosed':
      // A specific stream ended (e.g. screen share stopped).
      handleProducerClosed(data);
      break;
    case 'peerLeft':
      removeTile(`peer-${data.peerId}-cam`);
      removeTile(`peer-${data.peerId}-screen`);
      break;
    case 'activeSpeaker':
      highlightSpeaker(data.peerId);
      break;
    case 'chatMessage':
      addChatMessage(data.displayName, data.text);
      break;
    case 'consumerClosed':
      break; // covered by producerClosed / peerLeft
    case '_disconnected':
      setStatus('连接已断开');
      break;
  }
}

function handleProducerClosed(data: { producerId: string; peerId: string; mediaType: string }): void {
  producerInfo.delete(data.producerId);
  if (data.mediaType === 'screen') {
    removeTile(`peer-${data.peerId}-screen`);
  }
  // cam/mic closing without the peer leaving is uncommon in this demo; the
  // peer's cam tile is cleared on peerLeft.
}

// --- camera / mic toggles ---
async function toggleCam(): Promise<void> {
  if (!camProducer) return;
  if (camProducer.paused) {
    await camProducer.resume();
    camBtn.textContent = '关闭摄像头';
    camBtn.classList.remove('off');
  } else {
    await camProducer.pause();
    camBtn.textContent = '开启摄像头';
    camBtn.classList.add('off');
  }
}

async function toggleMic(): Promise<void> {
  if (!micProducer) return;
  if (micProducer.paused) {
    await micProducer.resume();
    micBtn.textContent = '关闭麦克风';
    micBtn.classList.remove('off');
  } else {
    await micProducer.pause();
    micBtn.textContent = '开启麦克风';
    micBtn.classList.add('off');
  }
}

// --- screen share ---
async function toggleScreen(): Promise<void> {
  if (screenProducer) {
    await stopScreen();
    return;
  }
  try {
    screenStream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: 15 },
      audio: false,
    });
  } catch {
    return; // user cancelled the picker
  }

  const track = screenStream.getVideoTracks()[0];
  // 'detail' biases the encoder toward sharpness over motion — good for text.
  if ('contentHint' in track) (track as any).contentHint = 'detail';

  screenProducer = await sendTransport.produce({
    track,
    // Single layer: screen content doesn't benefit from simulcast here.
    appData: { mediaType: 'screen' },
  });

  // If the user stops sharing via the browser's native control, clean up.
  track.onended = () => stopScreen();

  addTile('local-screen', '我的屏幕', screenStream, true, 'screen');
  screenBtn.textContent = '停止共享';
  screenBtn.classList.add('off');
}

async function stopScreen(): Promise<void> {
  if (screenProducer) {
    await signaling.request('closeProducer', { producerId: screenProducer.id });
    screenProducer.close();
    screenProducer = undefined;
  }
  screenStream?.getTracks().forEach((t) => t.stop());
  screenStream = undefined;
  removeTile('local-screen');
  screenBtn.textContent = '共享屏幕';
  screenBtn.classList.remove('off');
}

// --- chat ---
function sendChat(): void {
  const text = chatInput.value.trim();
  if (!text) return;
  signaling.request('chatMessage', { text }).catch(console.error);
  addChatMessage(nameInput.value + ' (我)', text);
  chatInput.value = '';
}

// --- active speaker ---
function highlightSpeaker(peerId: string | null): void {
  for (const el of grid.querySelectorAll('.tile.speaking')) {
    el.classList.remove('speaking');
  }
  if (!peerId) return;
  const tile = document.getElementById(`peer-${peerId}-cam`);
  tile?.classList.add('speaking');
}

// --- video tile management ---
const tileStreams = new Map<string, MediaStream>();

function addTile(
  id: string,
  label: string,
  stream: MediaStream,
  muted: boolean,
  variant: 'cam' | 'screen',
): void {
  tileStreams.set(id, stream);
  let tile = document.getElementById(id) as HTMLDivElement | null;
  if (!tile) {
    tile = document.createElement('div');
    tile.id = id;
    grid.appendChild(tile);
  }
  tile.className = 'tile ' + variant;
  const video = document.createElement('video');
  video.autoplay = true;
  video.playsInline = true;
  video.muted = muted; // local streams must be muted to avoid echo
  video.srcObject = stream;
  tile.innerHTML = '';
  tile.appendChild(video);
  const labelEl = document.createElement('div');
  labelEl.className = 'label';
  labelEl.textContent = label;
  tile.appendChild(labelEl);
}

function getTileStream(id: string): MediaStream | undefined {
  return tileStreams.get(id);
}

function refreshTile(id: string): void {
  const stream = tileStreams.get(id);
  const tile = document.getElementById(id);
  const video = tile?.querySelector('video');
  if (stream && video) (video as HTMLVideoElement).srcObject = stream;
}

function updateTileLabel(id: string, label: string): void {
  const labelEl = document.getElementById(id)?.querySelector('.label');
  if (labelEl) labelEl.textContent = label;
}

function removeTile(id: string): void {
  tileStreams.delete(id);
  document.getElementById(id)?.remove();
}

// --- chat rendering (textContent only — never innerHTML — to avoid XSS) ---
function addChatMessage(from: string, text: string): void {
  const msg = document.createElement('div');
  msg.className = 'msg';
  const fromEl = document.createElement('span');
  fromEl.className = 'from';
  fromEl.textContent = from;
  const textEl = document.createElement('span');
  textEl.textContent = text;
  msg.appendChild(fromEl);
  msg.appendChild(textEl);
  chatLog.appendChild(msg);
  chatLog.scrollTop = chatLog.scrollHeight;
}

function addSystemMessage(text: string): void {
  const msg = document.createElement('div');
  msg.className = 'msg system';
  msg.textContent = text;
  chatLog.appendChild(msg);
  chatLog.scrollTop = chatLog.scrollHeight;
}
