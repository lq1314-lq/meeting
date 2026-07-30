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
// Home screen + join/create modals.
const homeScreen = document.getElementById('home') as HTMLDivElement;
const cardJoin = document.getElementById('cardJoin') as HTMLButtonElement;
const cardQuick = document.getElementById('cardQuick') as HTMLButtonElement;
const cardSchedule = document.getElementById('cardSchedule') as HTMLButtonElement;
const cardShare = document.getElementById('cardShare') as HTMLButtonElement;
const joinModal = document.getElementById('joinModal') as HTMLDivElement;
const joinModalClose = document.getElementById('joinModalClose') as HTMLButtonElement;
const joinRoomId = document.getElementById('joinRoomId') as HTMLInputElement;
const joinName = document.getElementById('joinName') as HTMLInputElement;
const joinPassword = document.getElementById('joinPassword') as HTMLInputElement;
const joinConfirm = document.getElementById('joinConfirm') as HTMLButtonElement;
const createModal = document.getElementById('createModal') as HTMLDivElement;
const createModalClose = document.getElementById('createModalClose') as HTMLButtonElement;
const createTitle = document.getElementById('createTitle') as HTMLSpanElement;
const createName = document.getElementById('createName') as HTMLInputElement;
const createPassword = document.getElementById('createPassword') as HTMLInputElement;
const createConfirm = document.getElementById('createConfirm') as HTMLButtonElement;
const meetingIdEl = document.getElementById('meetingId') as HTMLSpanElement;
const camBtn = document.getElementById('camBtn') as HTMLButtonElement;
const camLabel = document.getElementById('camLabel') as HTMLSpanElement;
const micBtn = document.getElementById('micBtn') as HTMLButtonElement;
const micLabel = document.getElementById('micLabel') as HTMLSpanElement;
const screenBtn = document.getElementById('screenBtn') as HTMLButtonElement;
const screenLabel = document.getElementById('screenLabel') as HTMLSpanElement;
const statusEl = document.getElementById('status') as HTMLSpanElement;
const timerEl = document.getElementById('timer') as HTMLSpanElement;
const grid = document.getElementById('grid') as HTMLDivElement;
const chatPanel = document.getElementById('chat') as HTMLElement;
const chatBtn = document.getElementById('chatBtn') as HTMLButtonElement;
const chatClose = document.getElementById('chatClose') as HTMLButtonElement;
const chatLog = document.getElementById('chatLog') as HTMLDivElement;
const chatInput = document.getElementById('chatInput') as HTMLInputElement;
const chatSend = document.getElementById('chatSend') as HTMLButtonElement;
const membersLabel = document.getElementById('membersLabel') as HTMLSpanElement;
const leaveBtn = document.getElementById('leaveBtn') as HTMLButtonElement;
const speakingBanner = document.getElementById('speaking-banner') as HTMLDivElement;

// New controls (top bar + toolbar extras).
const layoutBtn = document.getElementById('layoutBtn') as HTMLButtonElement;
const layoutLabel = document.getElementById('layoutLabel') as HTMLSpanElement;
const hostBtn = document.getElementById('hostBtn') as HTMLButtonElement;
const settingsBtn = document.getElementById('settingsBtn') as HTMLButtonElement;
const fullscreenBtn = document.getElementById('fullscreenBtn') as HTMLButtonElement;
const handBtn = document.querySelector('.hand-btn') as HTMLButtonElement;
const sayInput = document.querySelector('.say-input') as HTMLInputElement;
const inviteBtn = document.getElementById('inviteBtn') as HTMLButtonElement;
const membersBtn = document.getElementById('membersBtn') as HTMLButtonElement;
const recordBtn = document.getElementById('recordBtn') as HTMLButtonElement;
const appsBtn = document.getElementById('appsBtn') as HTMLButtonElement;
const membersPanel = document.getElementById('members') as HTMLElement;
const membersClose = document.getElementById('membersClose') as HTMLButtonElement;
const membersTitle = document.getElementById('membersTitle') as HTMLSpanElement;
const memberList = document.getElementById('memberList') as HTMLDivElement;
const settingsModal = document.getElementById('settingsModal') as HTMLDivElement;
const settingsClose = document.getElementById('settingsClose') as HTMLButtonElement;
const camSelect = document.getElementById('camSelect') as HTMLSelectElement;
const micSelect = document.getElementById('micSelect') as HTMLSelectElement;
const spkSelect = document.getElementById('spkSelect') as HTMLSelectElement;
const toastEl = document.getElementById('toast') as HTMLDivElement;

// Our display name, chosen on the home screen. Defaulted for convenience.
let myName = 'user-' + Math.floor(Math.random() * 1000);
const myLabel = (): string => myName + ' (我)';

// Roster count: at least ourselves once joined.
let memberCount = 1;
function setMemberCount(n: number): void {
  memberCount = Math.max(1, n);
  membersLabel.textContent = `成员(${memberCount})`;
  renderMemberList();
}

// Peers who currently have a raised hand (peerId set). Our own hand is tracked
// separately via `myHandRaised`.
const raisedHands = new Set<string>();
let myHandRaised = false;

// Transient toast message at the bottom of the stage.
let toastTimer: ReturnType<typeof setTimeout> | undefined;
function showToast(text: string): void {
  toastEl.textContent = text;
  toastEl.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('show'), 2200);
}

// Meeting timer, started once we've joined.
let timerStart = 0;
let timerInterval: ReturnType<typeof setInterval> | undefined;
function startTimer(): void {
  timerStart = Date.now();
  timerInterval = setInterval(() => {
    const s = Math.floor((Date.now() - timerStart) / 1000);
    const mm = String(Math.floor(s / 60)).padStart(2, '0');
    const ss = String(s % 60).padStart(2, '0');
    timerEl.textContent = `${mm}:${ss}`;
  }, 1000);
}

// --- state ---
let device: Device;
let myPeerId = '';
let hostId = '';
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

// Device ids chosen in settings. Empty means "system default". Reused when
// (re)capturing so a picked camera/mic survives reconnects, and applied to
// remote <video> sinks for speaker selection.
let selectedCamId = '';
let selectedMicId = '';
let selectedSpkId = '';

const signaling = new Signaling(handleNotification);

function setStatus(text: string): void {
  statusEl.textContent = text;
}

camBtn.onclick = toggleCam;
micBtn.onclick = toggleMic;
screenBtn.onclick = toggleScreen;
chatSend.onclick = sendChat;
chatInput.onkeydown = (e) => {
  if (e.key === 'Enter') sendChat();
};

// --- home screen: join vs create ---
// 加入会议 -> ask for a meeting id, then join an existing room.
cardJoin.onclick = () => openJoinModal();
// 快速会议 -> create a new meeting and enter it.
cardQuick.onclick = () => openCreateModal('快速会议', false);
// 共享屏幕 -> create a new meeting and immediately start screen sharing.
cardShare.onclick = () => openCreateModal('共享屏幕', true);
// 预定会议 -> no scheduling backend in this demo.
cardSchedule.onclick = () => showToast('预定会议：本演示版暂未开放');

function openJoinModal(prefillId = ''): void {
  joinRoomId.value = prefillId;
  joinName.value = myName;
  joinPassword.value = '';
  joinModal.classList.remove('hidden');
  (prefillId ? joinName : joinRoomId).focus();
}
joinModalClose.onclick = () => joinModal.classList.add('hidden');
joinModal.onclick = (e) => {
  if (e.target === joinModal) joinModal.classList.add('hidden');
};
joinConfirm.onclick = () => submitJoin();
joinRoomId.onkeydown = (e) => {
  if (e.key === 'Enter') submitJoin();
};
joinName.onkeydown = (e) => {
  if (e.key === 'Enter') submitJoin();
};
joinPassword.onkeydown = (e) => {
  if (e.key === 'Enter') submitJoin();
};
function submitJoin(): void {
  const roomId = joinRoomId.value.trim();
  if (!roomId) {
    showToast('请输入会议号');
    joinRoomId.focus();
    return;
  }
  myName = joinName.value.trim() || myName;
  const password = joinPassword.value;
  joinModal.classList.add('hidden');
  enterMeeting({ roomId, create: false, password });
}

// Create-meeting modal is shared by 快速会议 and 共享屏幕; `autoShare` decides
// whether we start screen sharing right after entering.
let createAutoShare = false;
function openCreateModal(title: string, autoShare: boolean): void {
  createAutoShare = autoShare;
  createTitle.textContent = title;
  createName.value = myName;
  createPassword.value = '';
  createModal.classList.remove('hidden');
  createName.focus();
}
createModalClose.onclick = () => createModal.classList.add('hidden');
createModal.onclick = (e) => {
  if (e.target === createModal) createModal.classList.add('hidden');
};
createConfirm.onclick = () => submitCreate();
createName.onkeydown = (e) => {
  if (e.key === 'Enter') submitCreate();
};
createPassword.onkeydown = (e) => {
  if (e.key === 'Enter') submitCreate();
};
function submitCreate(): void {
  myName = createName.value.trim() || myName;
  const autoShare = createAutoShare;
  const password = createPassword.value;
  createModal.classList.add('hidden');
  enterMeeting({ create: true, autoShare, password });
}

// Click the meeting id in the top bar to copy it.
meetingIdEl.onclick = async () => {
  const id = meetingIdEl.dataset.id || '';
  if (!id) return;
  try {
    await navigator.clipboard.writeText(id);
    showToast('会议号已复制');
  } catch {
    prompt('会议号：', id);
  }
};

// Chat panel is toggled from the toolbar; the panel header can close it.
chatBtn.onclick = () => toggleChat();
chatClose.onclick = () => toggleChat(false);
function toggleChat(force?: boolean): void {
  const show = force ?? chatPanel.classList.contains('hidden');
  chatPanel.classList.toggle('hidden', !show);
  chatBtn.classList.toggle('active', show);
}

leaveBtn.onclick = () => {
  if (!confirm('确定要离开会议吗？')) return;
  // Disable auto-reconnect before tearing down so the closing socket doesn't
  // trigger a reconnect attempt during navigation.
  signaling.close();
  // Full reload is the simplest clean teardown of all media + transports.
  // Land back on the home screen (drop any ?room deep-link param).
  location.href = location.origin + location.pathname;
};

// --- layout toggle (grid <-> spotlight) ---
let spotlight = false;
layoutBtn.onclick = () => {
  spotlight = !spotlight;
  grid.classList.toggle('spotlight', spotlight);
  layoutLabel.textContent = spotlight ? '演讲者视图' : '宫格布局';
  if (spotlight) applySpotlight();
};

// In spotlight mode, promote the active speaker (or first tile) to the big slot.
function applySpotlight(peerId?: string | null): void {
  if (!spotlight) return;
  for (const el of grid.querySelectorAll('.tile.spotlighted')) {
    el.classList.remove('spotlighted');
  }
  let target: HTMLElement | null = null;
  if (peerId) {
    target =
      document.getElementById(peerId === myPeerId ? 'local-cam' : `peer-${peerId}-cam`);
  }
  // Prefer any active screen share, else the requested/first tile.
  const screenTile = grid.querySelector('.tile.screen') as HTMLElement | null;
  target = screenTile || target || (grid.querySelector('.tile') as HTMLElement | null);
  target?.classList.add('spotlighted');
}

// --- fullscreen ---
fullscreenBtn.onclick = () => {
  if (document.fullscreenElement) {
    document.exitFullscreen().catch(() => {});
  } else {
    document.documentElement.requestFullscreen().catch(() => {});
  }
};

// --- host tools: one-click mute-all ---
hostBtn.onclick = () => {
  if (hostId !== myPeerId) {
    showToast('只有主持人可以使用该功能');
    return;
  }
  if (memberCount <= 1) {
    showToast('当前没有其他参会者');
    return;
  }
  if (!confirm('确定要将全体成员静音吗？')) return;
  signaling.request('muteAll').catch(console.error);
  showToast('已请求全体静音');
};

// Reflect whether we're the host on the 主持人工具 button. Non-hosts see it
// dimmed and get a hint if they click.
function updateHostUI(): void {
  const isHost = hostId === myPeerId;
  hostBtn.classList.toggle('active', isHost);
  hostBtn.title = isHost ? '主持人工具：一键全员静音' : '仅主持人可用';
}

// A host asked everyone to mute. Pause our own mic (if we have one and it's
// live) so the toolbar state stays truthful.
async function applyHostMute(byName: string): Promise<void> {
  if (micProducer && !micProducer.paused) {
    await micProducer.pause();
    updateMicButton();
  }
  showToast(`${byName || '主持人'} 已将全体静音`);
}

// The host removed us from the meeting. Disable reconnect, tell the user, and
// return to the home screen.
function handleKicked(byName: string): void {
  signaling.close(); // prevent auto-reconnect back into the room
  alert(`你已被${byName || '主持人'}移出会议`);
  location.href = location.origin + location.pathname;
}

// --- settings modal ---
settingsBtn.onclick = () => openSettings();
settingsClose.onclick = () => settingsModal.classList.add('hidden');
settingsModal.onclick = (e) => {
  if (e.target === settingsModal) settingsModal.classList.add('hidden');
};
async function openSettings(): Promise<void> {
  settingsModal.classList.remove('hidden');
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    fillDeviceSelect(camSelect, devices, 'videoinput', '摄像头', selectedCamId);
    fillDeviceSelect(micSelect, devices, 'audioinput', '麦克风', selectedMicId);
    fillDeviceSelect(spkSelect, devices, 'audiooutput', '扬声器', selectedSpkId);
  } catch {
    /* enumeration may fail without permissions */
  }
}
function fillDeviceSelect(
  sel: HTMLSelectElement,
  devices: MediaDeviceInfo[],
  kind: MediaDeviceKind,
  fallback: string,
  current = '',
): void {
  const items = devices.filter((d) => d.kind === kind);
  sel.innerHTML = '';
  if (items.length === 0) {
    sel.innerHTML = `<option>无可用${fallback}</option>`;
    sel.disabled = true;
    return;
  }
  sel.disabled = false;
  for (const d of items) {
    const opt = document.createElement('option');
    opt.value = d.deviceId;
    opt.textContent = d.label || `${fallback} ${sel.length + 1}`;
    sel.appendChild(opt);
  }
  // Reflect the active device so the dropdown shows what's really in use.
  if (current) sel.value = current;
}

// --- device switching: apply the chosen input/output live ---
// Swap the camera: capture from the picked device, replace the track the
// camera producer is sending, and refresh our local preview. Falls back
// gracefully if the device can't be opened.
camSelect.onchange = async () => {
  const deviceId = camSelect.value;
  if (!deviceId) return;
  selectedCamId = deviceId;
  if (!camProducer) {
    showToast('当前没有摄像头轨道可切换');
    return;
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { deviceId: { exact: deviceId }, width: { ideal: 1280 }, height: { ideal: 720 } },
    });
    const track = stream.getVideoTracks()[0];
    await camProducer.replaceTrack({ track });
    // Swap the track in our local preview stream too.
    const old = localStream.getVideoTracks()[0];
    if (old) {
      localStream.removeTrack(old);
      old.stop();
    }
    localStream.addTrack(track);
    refreshTile('local-cam');
    showToast('已切换摄像头');
  } catch (err) {
    console.error('switch camera failed', err);
    showToast('切换摄像头失败');
  }
};

// Swap the microphone: same pattern as the camera.
micSelect.onchange = async () => {
  const deviceId = micSelect.value;
  if (!deviceId) return;
  selectedMicId = deviceId;
  if (!micProducer) {
    showToast('当前没有麦克风轨道可切换');
    return;
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { deviceId: { exact: deviceId } },
    });
    const track = stream.getAudioTracks()[0];
    await micProducer.replaceTrack({ track });
    const old = localStream.getAudioTracks()[0];
    if (old) {
      localStream.removeTrack(old);
      old.stop();
    }
    localStream.addTrack(track);
    showToast('已切换麦克风');
  } catch (err) {
    console.error('switch microphone failed', err);
    showToast('切换麦克风失败');
  }
};

// Route audio output to the chosen speaker. setSinkId is Chrome/Edge-only and
// applies per <video> element, so we set it on every tile's video.
spkSelect.onchange = async () => {
  const deviceId = spkSelect.value;
  if (!deviceId) return;
  selectedSpkId = deviceId;
  await applySpeaker(deviceId);
};

async function applySpeaker(deviceId: string): Promise<void> {
  const videos = grid.querySelectorAll('video');
  // setSinkId isn't in the DOM lib types; feature-detect before calling.
  const supported = videos.length > 0 && 'setSinkId' in (videos[0] as HTMLMediaElement);
  if (!supported) {
    showToast('当前浏览器不支持切换扬声器');
    return;
  }
  try {
    for (const v of videos) {
      await (v as HTMLMediaElement & { setSinkId(id: string): Promise<void> }).setSinkId(deviceId);
    }
    showToast('已切换扬声器');
  } catch (err) {
    console.error('switch speaker failed', err);
    showToast('切换扬声器失败');
  }
}

// --- raise hand ---
handBtn.onclick = () => {
  myHandRaised = !myHandRaised;
  handBtn.classList.toggle('active', myHandRaised);
  signaling.request('raiseHand', { raised: myHandRaised }).catch(console.error);
  setTileHand('local-cam', myHandRaised);
  showToast(myHandRaised ? '你举手了' : '你已放下手');
  renderMemberList();
};

// --- quick "say something" -> reuses the chat channel ---
sayInput.onkeydown = (e) => {
  if (e.key !== 'Enter') return;
  const text = sayInput.value.trim();
  if (!text) return;
  signaling.request('chatMessage', { text }).catch(console.error);
  addChatMessage(myLabel(), text, true);
  sayInput.value = '';
  showToast('已发送到聊天');
};

// --- invite: copy a deep link that opens the join modal prefilled ---
inviteBtn.onclick = async () => {
  const id = meetingIdEl.dataset.id || '';
  const url = new URL(location.href);
  url.searchParams.set('room', id);
  const link = url.toString();
  const text = id ? `邀请你加入会议\n会议号：${id}\n链接：${link}` : link;
  try {
    await navigator.clipboard.writeText(text);
    showToast('邀请信息已复制到剪贴板');
  } catch {
    prompt('复制邀请信息：', text);
  }
};

// --- members panel ---
membersBtn.onclick = () => toggleMembers();
membersClose.onclick = () => toggleMembers(false);
function toggleMembers(force?: boolean): void {
  const show = force ?? membersPanel.classList.contains('hidden');
  membersPanel.classList.toggle('hidden', !show);
  membersBtn.classList.toggle('active', show);
  if (show) renderMemberList();
}

function renderMemberList(): void {
  if (!memberList) return;
  membersTitle.textContent = `成员 (${memberCount})`;
  memberList.innerHTML = '';
  // Self first, then the other peers. The host gets a 主持人 tag.
  const meIsHost = hostId === myPeerId;
  memberList.appendChild(memberRow('', myLabel(), meIsHost ? '主持人' : '', myHandRaised, false));
  for (const [peerId, name] of peerLabels) {
    // Host sees action buttons on every other row; guests see none.
    memberList.appendChild(
      memberRow(peerId, name, hostId === peerId ? '主持人' : '', raisedHands.has(peerId), meIsHost),
    );
  }
}
function memberRow(
  peerId: string,
  name: string,
  tag: string,
  hand: boolean,
  showActions: boolean,
): HTMLDivElement {
  const row = document.createElement('div');
  row.className = 'member-row';
  const circle = document.createElement('div');
  circle.className = 'm-circle';
  circle.textContent = firstChar(name);
  const nameEl = document.createElement('div');
  nameEl.className = 'm-name';
  nameEl.textContent = name;
  row.appendChild(circle);
  row.appendChild(nameEl);
  if (tag) {
    const tagEl = document.createElement('span');
    tagEl.className = 'm-tag';
    tagEl.textContent = tag;
    row.appendChild(tagEl);
  }
  if (hand) {
    const handEl = document.createElement('span');
    handEl.className = 'm-hand';
    handEl.innerHTML =
      '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M18 11V6a2 2 0 0 0-2-2 2 2 0 0 0-2 2M14 10V4a2 2 0 0 0-2-2 2 2 0 0 0-2 2v2M10 10.5V6a2 2 0 0 0-2-2 2 2 0 0 0-2 2v8" fill="none" stroke="currentColor" stroke-width="1.8"/></svg>';
    row.appendChild(handEl);
  }
  // Host-only per-participant controls: mute / transfer host / remove.
  if (showActions && peerId) {
    const actions = document.createElement('div');
    actions.className = 'm-actions';
    actions.appendChild(memberAction('静音', '请该成员静音', () => hostMutePeer(peerId, name)));
    actions.appendChild(memberAction('设为主持人', '移交主持人', () => hostTransfer(peerId, name)));
    actions.appendChild(memberAction('移除', '将该成员移出会议', () => hostKick(peerId, name), true));
    row.appendChild(actions);
  }
  return row;
}
function memberAction(
  label: string,
  title: string,
  onClick: () => void,
  danger = false,
): HTMLButtonElement {
  const btn = document.createElement('button');
  btn.className = 'm-action' + (danger ? ' danger' : '');
  btn.textContent = label;
  btn.title = title;
  btn.onclick = onClick;
  return btn;
}

// --- host actions on a single participant ---
function hostMutePeer(peerId: string, name: string): void {
  signaling.request('mutePeer', { peerId }).catch((e) => showToast('静音失败: ' + e.message));
  showToast(`已请求 ${name} 静音`);
}
function hostTransfer(peerId: string, name: string): void {
  if (!confirm(`确定把主持人移交给 ${name} 吗？`)) return;
  signaling
    .request('transferHost', { peerId })
    .then(() => {
      // Server broadcasts hostChanged to everyone (incl. us) to update state.
      showToast(`已将主持人移交给 ${name}`);
    })
    .catch((e) => showToast('移交失败: ' + e.message));
}
function hostKick(peerId: string, name: string): void {
  if (!confirm(`确定将 ${name} 移出会议吗？`)) return;
  signaling.request('kickPeer', { peerId }).catch((e) => showToast('移除失败: ' + e.message));
  showToast(`已将 ${name} 移出会议`);
}

// --- record (local MediaRecorder of our own stream) ---
let mediaRecorder: MediaRecorder | undefined;
let recordedChunks: Blob[] = [];
recordBtn.onclick = () => {
  if (mediaRecorder && mediaRecorder.state !== 'inactive') {
    mediaRecorder.stop();
    return;
  }
  startRecording();
};
function startRecording(): void {
  if (!localStream || localStream.getTracks().length === 0) {
    showToast('没有可录制的本地音视频');
    return;
  }
  try {
    recordedChunks = [];
    mediaRecorder = new MediaRecorder(localStream);
  } catch {
    showToast('当前浏览器不支持录制');
    return;
  }
  mediaRecorder.ondataavailable = (e) => {
    if (e.data.size > 0) recordedChunks.push(e.data);
  };
  mediaRecorder.onstop = () => {
    const blob = new Blob(recordedChunks, { type: recordedChunks[0]?.type || 'video/webm' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `meeting-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.webm`;
    a.click();
    URL.revokeObjectURL(url);
    recordBtn.classList.remove('recording');
    showToast('录制已保存');
  };
  mediaRecorder.start();
  recordBtn.classList.add('recording');
  showToast('开始录制本地画面');
}

// --- apps (placeholder) ---
appsBtn.onclick = () => showToast('应用中心：本演示版暂未开放');

// Mark/unmark a raised-hand badge on a tile.
function setTileHand(tileId: string, raised: boolean): void {
  const tile = document.getElementById(tileId);
  if (!tile) return;
  tile.classList.toggle('hand-raised', raised);
  if (raised && !tile.querySelector('.hand-badge')) {
    const badge = document.createElement('div');
    badge.className = 'hand-badge';
    badge.innerHTML =
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 11V6a2 2 0 0 0-2-2 2 2 0 0 0-2 2M14 10V4a2 2 0 0 0-2-2 2 2 0 0 0-2 2v2M10 10.5V6a2 2 0 0 0-2-2 2 2 0 0 0-2 2v8"/><path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15"/></svg>';
    tile.appendChild(badge);
  }
}

// Connect, join (or create) the room, publish local media, and swap the home
// screen for the meeting UI. Errors (e.g. 会议不存在) leave the home screen up.
interface EnterOpts {
  roomId?: string;
  create: boolean;
  autoShare?: boolean;
  password?: string;
}
let entering = false;
// Remember how we joined so a reconnect can re-enter the same room. Screen
// share is not auto-restored on reconnect (the browser needs a fresh gesture),
// so we drop autoShare from the saved copy.
let lastEnterOpts: EnterOpts | undefined;
async function enterMeeting(opts: EnterOpts): Promise<void> {
  if (entering) return;
  entering = true;
  lastEnterOpts = { roomId: opts.roomId, create: opts.create, password: opts.password };
  setStatus('连接中…');

  try {
    await signaling.connect(WS_URL);

    // 1. Ask the server to create or join the room. The reply is our welcome:
    //    peerId, meeting id, host, router capabilities, and the current roster.
    const welcome = await signaling.request('joinRoom', {
      roomId: opts.roomId,
      create: opts.create,
      displayName: myName,
      password: opts.password,
    });
    myPeerId = welcome.peerId;
    hostId = welcome.hostId || '';
    // Stash the signaling token; every later request carries it automatically.
    if (welcome.token) signaling.setToken(welcome.token);
    for (const p of welcome.peers || []) {
      peerLabels.set(p.peerId, p.displayName);
      if (p.handRaised) raisedHands.add(p.peerId);
    }
    showMeetingId(welcome.meetingId, !!welcome.hasPassword);
    if (opts.create && welcome.hasPassword) {
      showToast('会议已设置密码，请把密码同步给参会者');
    }

    // 2. Load a mediasoup Device with the router's RTP capabilities.
    device = new Device();
    await device.load({ routerRtpCapabilities: welcome.routerRtpCapabilities });

    // 3. Capture local camera + mic, degrading gracefully. Machines without a
    //    webcam (or with a blocked one) should still join with mic only, or
    //    even view-only. We probe which devices exist, then request only those,
    //    and fall back to audio-only if the combined request fails.
    localStream = await captureLocalMedia();
    if (localStream.getTracks().length > 0) {
      addTile('local-cam', myLabel(), localStream, true, 'cam');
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

    // Reflect initial toggle state on the buttons.
    updateCamButton();
    updateMicButton();
    updateHostUI();

    // Enter the meeting room UI: drop the home screen and start the clock.
    homeScreen.classList.add('hidden');
    startTimer();
    setMemberCount(1 + peerLabels.size);

    // Keep the view-only status if capture produced nothing.
    if (camProducer || micProducer) setStatus('已连接');

    // 共享屏幕 card: kick off screen sharing right after entering.
    if (opts.autoShare) toggleScreen().catch(console.error);
  } catch (err) {
    console.error(err);
    const msg = (err as Error).message;
    setStatus('未连接');
    showToast(msg === '会议不存在' ? '会议不存在，请检查会议号' : '进入会议失败: ' + msg);
    // Drop the half-open socket so the next attempt starts clean.
    signaling.close();
    resetMeetingState();
  } finally {
    entering = false;
  }
}

// Show the meeting id chip in the top bar and stash it for copy/invite.
function showMeetingId(id: string, locked = false): void {
  if (!id) return;
  // Lock glyph hints the meeting is password-protected.
  meetingIdEl.textContent = locked ? `🔒 会议号 ${id}` : `会议号 ${id}`;
  meetingIdEl.dataset.id = id;
  meetingIdEl.classList.remove('hidden');
}

// Clear per-meeting state after a failed entry so a retry is clean.
function resetMeetingState(): void {
  myPeerId = '';
  hostId = '';
  peerLabels.clear();
  raisedHands.clear();
}

// Tear down all media objects and video tiles without leaving the meeting UI.
// Used before rebuilding the session on reconnect: the server has already
// discarded our old peer (producers, consumers, transports), so we drop the
// client-side mirrors and start fresh.
function teardownMedia(): void {
  try { camProducer?.close(); } catch { /* noop */ }
  try { micProducer?.close(); } catch { /* noop */ }
  try { screenProducer?.close(); } catch { /* noop */ }
  camProducer = micProducer = screenProducer = undefined;
  try { sendTransport?.close(); } catch { /* noop */ }
  try { recvTransport?.close(); } catch { /* noop */ }
  // Stop local capture so the camera light goes off between attempts.
  try { localStream?.getTracks().forEach((t) => t.stop()); } catch { /* noop */ }
  try { screenStream?.getTracks().forEach((t) => t.stop()); } catch { /* noop */ }
  screenStream = undefined;
  // Drop every video tile and its backing stream.
  for (const id of [...tileStreams.keys()]) removeTile(id);
  grid.querySelectorAll('.tile').forEach((el) => el.remove());
  producerInfo.clear();
  peerLabels.clear();
  raisedHands.clear();
}

// Rebuild the whole session over a freshly reconnected socket: rejoin the same
// room, reload the device, recapture media, recreate transports, and re-consume
// everyone. On failure we surface a terminal disconnect.
let rebuilding = false;
async function reconnectSession(): Promise<void> {
  if (rebuilding || !lastEnterOpts) return;
  rebuilding = true;
  setStatus('正在恢复会议…');
  try {
    teardownMedia();

    // Rejoin: after a drop we always join (never create) the existing room.
    const welcome = await signaling.request('joinRoom', {
      roomId: lastEnterOpts.roomId || meetingIdEl.dataset.id,
      create: false,
      displayName: myName,
      password: lastEnterOpts.password,
    });
    myPeerId = welcome.peerId;
    hostId = welcome.hostId || '';
    if (welcome.token) signaling.setToken(welcome.token);
    for (const p of welcome.peers || []) {
      peerLabels.set(p.peerId, p.displayName);
      if (p.handRaised) raisedHands.add(p.peerId);
    }

    // Reload the mediasoup Device (a closed one can't be reused).
    device = new Device();
    await device.load({ routerRtpCapabilities: welcome.routerRtpCapabilities });

    // Recapture local media and re-show our own tile.
    localStream = await captureLocalMedia();
    if (localStream.getTracks().length > 0) {
      addTile('local-cam', myLabel(), localStream, true, 'cam');
    }

    await createSendTransport();
    await createRecvTransport();

    const existing = await signaling.request('getProducers');
    for (const p of existing) {
      producerInfo.set(p.producerId, { peerId: p.peerId, mediaType: p.mediaType });
      await consume(p.producerId);
    }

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
    camBtn.disabled = !camProducer;
    micBtn.disabled = !micProducer;
    updateCamButton();
    updateMicButton();
    updateHostUI();
    setMemberCount(1 + peerLabels.size);
    setStatus('已连接');
    showToast('已重新连接');
  } catch (err) {
    console.error('reconnect failed', err);
    setStatus('重连失败');
    showToast('重连失败：' + (err as Error).message);
    signaling.close();
  } finally {
    rebuilding = false;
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

  // Honor a device previously picked in settings (survives reconnects).
  const videoConstraint: MediaTrackConstraints | false = hasCam
    ? {
        width: { ideal: 1280 },
        height: { ideal: 720 },
        ...(selectedCamId ? { deviceId: { ideal: selectedCamId } } : {}),
      }
    : false;
  const audioConstraint: MediaTrackConstraints | boolean = hasMic
    ? (selectedMicId ? { deviceId: { ideal: selectedMicId } } : true)
    : false;

  // Try the best combo first, then progressively degrade.
  const attempts: MediaStreamConstraints[] = [];
  if (videoConstraint && hasMic) attempts.push({ video: videoConstraint, audio: audioConstraint });
  if (videoConstraint) attempts.push({ video: videoConstraint, audio: false });
  if (hasMic) attempts.push({ video: false, audio: audioConstraint });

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
    // Restore a raised-hand badge if this peer already had a hand up.
    if (!isScreen && raisedHands.has(info.peerId)) setTileHand(tileId, true);
  }
  stream.addTrack(consumer.track);
  refreshTile(tileId);
  applySpotlight();
  // Route this new tile's audio to the chosen speaker, if one was picked.
  if (selectedSpkId) applySpeaker(selectedSpkId).catch(() => {});

  await signaling.request('resumeConsumer', { consumerId: data.id });
}

function handleNotification(action: string, data: any): void {
  switch (action) {
    case 'hostChanged':
      hostId = data.hostId || '';
      // If we were promoted, the server sends a refreshed token with role:host.
      if (data.token) signaling.setToken(data.token);
      updateHostUI();
      if (hostId === myPeerId) showToast('你已成为主持人');
      renderMemberList();
      break;
    case 'mutedByHost':
      applyHostMute(data.byName);
      break;
    case 'forceMute':
      // Host muted just us. Same soft-mute behavior as mutedByHost.
      applyHostMute(data.byName);
      break;
    case 'roleChanged':
      // Our role changed (e.g. demoted from host after transferring). Refresh
      // the token so later requests carry truthful claims.
      if (data.token) signaling.setToken(data.token);
      break;
    case 'kicked':
      handleKicked(data.byName);
      break;
    case 'peerJoined':
      peerLabels.set(data.peerId, data.displayName);
      setMemberCount(1 + peerLabels.size);
      setStatus(`已连接 — ${data.displayName} 加入`);
      addSystemMessage(`${data.displayName} 加入了会议`);
      renderMemberList();
      break;
    case 'peerUpdated':
      peerLabels.set(data.peerId, data.displayName);
      updateTileLabel(`peer-${data.peerId}-cam`, data.displayName);
      renderMemberList();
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
      peerLabels.delete(data.peerId);
      raisedHands.delete(data.peerId);
      setMemberCount(1 + peerLabels.size);
      renderMemberList();
      break;
    case 'activeSpeaker':
      highlightSpeaker(data.peerId);
      break;
    case 'chatMessage':
      addChatMessage(data.displayName, data.text);
      break;
    case 'handChanged':
      if (data.raised) raisedHands.add(data.peerId);
      else raisedHands.delete(data.peerId);
      setTileHand(`peer-${data.peerId}-cam`, data.raised);
      if (data.raised) showToast(`${data.displayName} 举手了`);
      renderMemberList();
      break;
    case 'consumerClosed':
      break; // covered by producerClosed / peerLeft
    case '_reconnecting':
      // Socket dropped; the signaling layer is retrying with backoff.
      setStatus(`连接中断，正在重连…（第 ${data.attempt} 次）`);
      break;
    case '_reconnected':
      // Socket is back. Rebuild the whole session (rejoin + remedia).
      reconnectSession();
      break;
    case '_disconnected':
      // Either an intentional leave, or reconnection gave up after max retries.
      if (!rebuilding) {
        setStatus('连接已断开');
        showToast('连接已断开，请重新加入会议');
      }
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
// Button label mirrors Tencent Meeting: shows the action you can take next.
// paused (off) -> "开启视频" / "解除静音"; live (on) -> "停止视频" / "静音".
function updateCamButton(): void {
  const on = !!camProducer && !camProducer.paused;
  camLabel.textContent = on ? '停止视频' : '开启视频';
  camBtn.classList.toggle('warn', !on);
  // reflect no-video state on our own tile
  const tile = document.getElementById('local-cam');
  tile?.classList.toggle('has-video', on);
}

function updateMicButton(): void {
  const on = !!micProducer && !micProducer.paused;
  micLabel.textContent = on ? '静音' : '解除静音';
  micBtn.classList.toggle('warn', !on);
}

async function toggleCam(): Promise<void> {
  if (!camProducer) return;
  if (camProducer.paused) await camProducer.resume();
  else await camProducer.pause();
  updateCamButton();
}

async function toggleMic(): Promise<void> {
  if (!micProducer) return;
  if (micProducer.paused) await micProducer.resume();
  else await micProducer.pause();
  updateMicButton();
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
  screenLabel.textContent = '停止共享';
  screenBtn.classList.add('active');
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
  screenLabel.textContent = '共享屏幕';
  screenBtn.classList.remove('active');
}

// --- chat ---
function sendChat(): void {
  const text = chatInput.value.trim();
  if (!text) return;
  signaling.request('chatMessage', { text }).catch(console.error);
  addChatMessage(myLabel(), text, true);
  chatInput.value = '';
}

// --- active speaker ---
function highlightSpeaker(peerId: string | null): void {
  for (const el of grid.querySelectorAll('.tile.speaking')) {
    el.classList.remove('speaking');
  }
  if (!peerId) {
    speakingBanner.textContent = '正在讲话:';
    return;
  }
  const isMe = peerId === myPeerId;
  const tileId = isMe ? 'local-cam' : `peer-${peerId}-cam`;
  const tile = document.getElementById(tileId);
  tile?.classList.add('speaking');
  const name = isMe ? myLabel() : peerLabels.get(peerId) || peerId.slice(0, 8);
  speakingBanner.textContent = `正在讲话: ${name}`;
  applySpotlight(peerId);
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
  tile.innerHTML = '';

  const video = document.createElement('video');
  video.autoplay = true;
  video.playsInline = true;
  video.muted = muted; // local streams must be muted to avoid echo
  video.srcObject = stream;
  tile.appendChild(video);

  // Avatar placeholder shown (via CSS) whenever the tile has no live video.
  const avatar = document.createElement('div');
  avatar.className = 'avatar';
  const circle = document.createElement('div');
  circle.className = 'circle';
  circle.textContent = firstChar(label);
  const nameEl = document.createElement('div');
  nameEl.className = 'name';
  nameEl.textContent = label;
  avatar.appendChild(circle);
  avatar.appendChild(nameEl);
  tile.appendChild(avatar);

  // Corner label (shown over live video).
  const labelEl = document.createElement('div');
  labelEl.className = 'label';
  labelEl.textContent = label;
  tile.appendChild(labelEl);

  updateTileVideoState(id);
}

// Take the first visible character for the avatar circle, skipping spaces.
function firstChar(label: string): string {
  const trimmed = label.trim();
  return trimmed ? [...trimmed][0].toUpperCase() : '?';
}

// Toggle `has-video` based on whether the tile's stream carries a live,
// unmuted video track. Drives the avatar-vs-video display in CSS.
function updateTileVideoState(id: string): void {
  const tile = document.getElementById(id);
  const stream = tileStreams.get(id);
  if (!tile || !stream) return;
  const track = stream.getVideoTracks()[0];
  const live = !!track && track.readyState === 'live' && track.enabled;
  tile.classList.toggle('has-video', live);
}

function getTileStream(id: string): MediaStream | undefined {
  return tileStreams.get(id);
}

function refreshTile(id: string): void {
  const stream = tileStreams.get(id);
  const tile = document.getElementById(id);
  const video = tile?.querySelector('video');
  if (stream && video) (video as HTMLVideoElement).srcObject = stream;
  updateTileVideoState(id);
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
function addChatMessage(from: string, text: string, mine = false): void {
  const msg = document.createElement('div');
  msg.className = mine ? 'msg mine' : 'msg';
  const fromEl = document.createElement('span');
  fromEl.className = 'from';
  fromEl.textContent = from;
  const bodyEl = document.createElement('span');
  bodyEl.className = 'body';
  bodyEl.textContent = text;
  msg.appendChild(fromEl);
  msg.appendChild(bodyEl);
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

// --- home screen init ---
function initHome(): void {
  // Fill today's date on the right-hand panel (matches the reference layout).
  const now = new Date();
  const bigDate = document.getElementById('homeBigDate');
  const dayLabel = document.getElementById('homeDayLabel');
  if (bigDate) bigDate.textContent = `${now.getMonth() + 1}月${now.getDate()}日`;
  if (dayLabel) {
    const weekdays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
    dayLabel.textContent = `${weekdays[now.getDay()]} ${now.getMonth() + 1}月${now.getDate()}日`;
  }
  const railAvatar = document.getElementById('railAvatar');
  if (railAvatar) railAvatar.textContent = firstChar(myName);

  // Deep link: ?room=<id> opens the join modal prefilled with that id.
  const room = new URLSearchParams(location.search).get('room');
  if (room) openJoinModal(room);
}
initHome();
