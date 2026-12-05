import type { CallCandidate, CallMedia, Identity } from '../types';
import type { WireCall } from './protocol';

export type CallPhase = 'outgoing' | 'incoming' | 'connecting' | 'active' | 'ended';

export interface CallSnapshot {
  id: string;
  peer: string;
  media: CallMedia;
  video: boolean;
  phase: CallPhase;
  direction: 'in' | 'out';
  muted: boolean;
  cameraOff: boolean;
  screenSharing: boolean;
  startedAt: number | null;
  localStream: MediaStream | null;
  remoteStream: MediaStream | null;
  error?: string;
}

interface CallSession {
  id: string;
  peer: string;
  media: CallMedia;
  video: boolean;
  phase: CallPhase;
  direction: 'in' | 'out';
  pc: RTCPeerConnection | null;
  local: MediaStream | null;
  remote: MediaStream;
  offerSdp?: string;
  pendingIce: RTCIceCandidateInit[];
  timeout: ReturnType<typeof setTimeout> | null;
  startedAt: number | null;
  muted: boolean;
  cameraOff: boolean;
  screenSharing: boolean;
  cameraTrack: MediaStreamTrack | null;
  screenTrack: MediaStreamTrack | null;
  restartCount: number;
  disconnectTimer: ReturnType<typeof setTimeout> | null;
  accepting: boolean;
  sharingPending: boolean;
  cameraPending: boolean;
  error?: string;
}

interface CallOptions {
  send: (peer: string, wire: WireCall) => void;
  iceServers: () => RTCIceServer[];
  onUpdate: (snapshot: CallSnapshot | null) => void;
  onEnded?: (callId: string) => void;
}

const OFFER_TIMEOUT = 45_000;
const CONNECT_TIMEOUT = 30_000;

function randomCallId(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (value) => value.toString(16).padStart(2, '0')).join('');
}

function mediaError(): string {
  return 'Нет доступа к микрофону или камере.';
}

export class CallManager {
  private identity: Identity | null = null;
  private options: CallOptions;
  private current: CallSession | null = null;
  private disposed = false;

  constructor(options: CallOptions) {
    this.options = options;
  }

  setIdentity(identity: Identity | null): void {
    this.identity = identity;
    if (!identity) this.hangup();
  }

  snapshot(): CallSnapshot | null {
    const s = this.current;
    if (!s) return null;
    return {
      id: s.id,
      peer: s.peer,
      media: s.media,
      video: s.video,
      phase: s.phase,
      direction: s.direction,
      muted: s.muted,
      cameraOff: s.cameraOff,
      screenSharing: s.screenSharing,
      startedAt: s.startedAt,
      localStream: s.local,
      remoteStream: s.remote,
      error: s.error,
    };
  }

  private emit(): void {
    if (!this.disposed) this.options.onUpdate(this.snapshot());
  }

  private send(peer: string, wire: Omit<WireCall, 'v' | 't'>): void {
    this.options.send(peer, { v: 1, t: 'call', ...wire });
  }

  private startTimer(session: CallSession, ms: number, reason: string): void {
    if (session.timeout) clearTimeout(session.timeout);
    session.timeout = setTimeout(() => {
      if (this.current !== session) return;
      if (session.phase === 'incoming') {
        this.send(session.peer, { action: 'reject', callId: session.id, reason: 'missed' });
        this.finish(session, 'Пропущенный звонок', false);
      } else {
        this.send(session.peer, { action: 'end', callId: session.id, reason });
        this.finish(session, 'Звонок не состоялся', false);
      }
    }, ms);
  }

  private async ensureLocal(session: CallSession): Promise<boolean> {
    try {
      session.local = await navigator.mediaDevices.getUserMedia({
        audio: true,
        video: session.video
          ? { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: 'user' }
          : false,
      });
      return true;
    } catch {
      if (session.video) {
        try {
          session.local = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
          session.video = false;
          session.media = 'audio';
          return true;
        } catch {
          /* fall through */
        }
      }
      return false;
    }
  }

  private createPeer(session: CallSession): void {
    const pc = new RTCPeerConnection({ iceServers: this.options.iceServers() });
    session.pc = pc;
    for (const track of session.local?.getTracks() ?? []) {
      pc.addTrack(track, session.local!);
    }
    pc.onicecandidate = (event) => {
      if (!event.candidate) return;
      this.send(session.peer, {
        action: 'ice',
        callId: session.id,
        candidate: event.candidate.toJSON() as CallCandidate,
      });
    };
    pc.ontrack = (event) => {
      const streams = event.streams;
      if (streams[0]) {
        for (const track of streams[0].getTracks()) {
          if (!session.remote.getTracks().some((item) => item.id === track.id)) {
            session.remote.addTrack(track);
          }
        }
      } else if (!session.remote.getTracks().some((item) => item.id === event.track.id)) {
        session.remote.addTrack(event.track);
      }
      if (event.track.kind === 'video') session.video = true;
      this.emit();
    };
    pc.onconnectionstatechange = () => {
      if (this.current !== session) return;
      if (session.disconnectTimer) clearTimeout(session.disconnectTimer);
      session.disconnectTimer = null;
      if (pc.connectionState === 'connected') {
        if (session.timeout) clearTimeout(session.timeout);
        session.timeout = null;
        if (session.phase !== 'active') {
          session.phase = 'active';
          if (!session.startedAt) session.startedAt = Date.now();
          this.emit();
        }
      } else if (pc.connectionState === 'disconnected' || pc.connectionState === 'failed') {
        session.disconnectTimer = setTimeout(() => {
          if (this.current !== session || pc.connectionState === 'connected') return;
          if (session.direction === 'out') {
            void this.restartIce(session);
            return;
          }
          // The callee cannot safely create a competing offer. Ask the caller
          // to restart ICE, then give it time to answer before dropping.
          this.send(session.peer, { action: 'restart', callId: session.id });
          session.disconnectTimer = setTimeout(() => {
            if (this.current === session && session.phase !== 'active') {
              this.finish(session, 'Соединение потеряно', true);
            }
          }, 8000);
        }, 5000);
      }
    };
  }

  async start(peer: string, media: CallMedia): Promise<boolean> {
    if (this.current || !this.identity) return false;
    const session: CallSession = {
      id: randomCallId(),
      peer,
      media,
      video: media === 'video',
      phase: 'outgoing',
      direction: 'out',
      pc: null,
      local: null,
      remote: new MediaStream(),
      pendingIce: [],
      timeout: null,
      startedAt: null,
      muted: false,
      cameraOff: false,
      screenSharing: false,
      cameraTrack: null,
      screenTrack: null,
      restartCount: 0,
      disconnectTimer: null,
      accepting: false,
      sharingPending: false,
      cameraPending: false,
    };
    this.current = session;
    this.emit();
    if (!(await this.ensureLocal(session))) {
      this.finish(session, mediaError(), true);
      return false;
    }
    if (this.current !== session || session.phase !== 'outgoing') {
      for (const track of session.local?.getTracks() ?? []) track.stop();
      session.local = null;
      return false;
    }
    session.cameraTrack = session.local?.getVideoTracks()[0] ?? null;
    this.createPeer(session);
    try {
      const offer = await session.pc!.createOffer({
        offerToReceiveAudio: true,
        offerToReceiveVideo: true,
      });
      await session.pc!.setLocalDescription(offer);
      this.send(peer, {
        action: 'offer',
        callId: session.id,
        media: session.media,
        sdp: offer.sdp,
        name: this.identity.name,
        video: session.video,
      });
      this.startTimer(session, OFFER_TIMEOUT, 'no-answer');
      return true;
    } catch {
      this.finish(session, 'Не удалось начать звонок', true);
      return false;
    }
  }

  async handleSignal(from: string, wire: WireCall): Promise<void> {
    if (wire.action === 'offer') {
      if (!wire.sdp) return;
      if (this.current) {
        if (this.current.id === wire.callId) {
          if (this.current.phase === 'incoming') {
            this.current.offerSdp = wire.sdp;
            return;
          }
          if (
            (this.current.phase === 'active' || this.current.phase === 'connecting') &&
            wire.sdp
          ) {
            await this.handleRenegotiation(this.current, wire);
            return;
          }
          this.send(from, { action: 'reject', callId: wire.callId, reason: 'busy' });
          return;
        }
        // Classic call glare: both sides dialed each other. The lower public
        // key keeps its outgoing call; the higher one drops its own call and
        // accepts the lower side's offer instead of both timing out.
        if (this.current.phase === 'outgoing' && this.identity) {
          if (this.identity.pk < from) {
            this.send(from, { action: 'reject', callId: wire.callId, reason: 'busy' });
            return;
          }
          const outgoing = this.current;
          this.send(outgoing.peer, {
            action: 'end',
            callId: outgoing.id,
            reason: 'glare',
          });
          this.finish(outgoing, 'Звонок перенаправлен', false);
        } else {
          this.send(from, { action: 'reject', callId: wire.callId, reason: 'busy' });
          return;
        }
      }
      const session: CallSession = {
        id: wire.callId,
        peer: from,
        media: wire.media === 'video' ? 'video' : 'audio',
        video: Boolean(wire.video),
        phase: 'incoming',
        direction: 'in',
        pc: null,
        local: null,
        remote: new MediaStream(),
        offerSdp: wire.sdp,
        pendingIce: [],
        timeout: null,
        startedAt: null,
        muted: false,
        cameraOff: false,
        screenSharing: false,
        cameraTrack: null,
        screenTrack: null,
        restartCount: 0,
        disconnectTimer: null,
        accepting: false,
        sharingPending: false,
        cameraPending: false,
      };
      this.current = session;
      this.startTimer(session, OFFER_TIMEOUT, 'missed');
      this.emit();
      return;
    }
    const session = this.current;
    if (!session || session.id !== wire.callId) return;
    if (wire.action === 'answer') {
      if (!wire.sdp || !session.pc) return;
      if (session.pc.signalingState !== 'have-local-offer') return;
      try {
        await session.pc.setRemoteDescription({ type: 'answer', sdp: wire.sdp });
        await this.flushIce(session);
        if (session.pc.connectionState === 'connected') {
          if (session.timeout) clearTimeout(session.timeout);
          session.timeout = null;
          session.phase = 'active';
          if (!session.startedAt) session.startedAt = Date.now();
        } else {
          session.phase = 'connecting';
          this.startTimer(session, CONNECT_TIMEOUT, 'failed');
        }
        this.emit();
      } catch {
        this.finish(session, 'Не удалось соединиться', true);
      }
      return;
    }
    if (wire.action === 'ice') {
      if (!wire.candidate) return;
      if (session.pc?.remoteDescription) {
        try {
          await session.pc.addIceCandidate(wire.candidate);
        } catch {
          /* ignore */
        }
      } else {
        session.pendingIce.push(wire.candidate);
      }
      return;
    }
    if (wire.action === 'restart') {
      if (session.direction === 'out') void this.restartIce(session);
      return;
    }
    if (wire.action === 'end') {
      this.finish(session, 'Звонок завершён', false);
      return;
    }
    if (wire.action === 'reject') {
      const reason =
        wire.reason === 'busy'
          ? 'Собеседник уже в другом звонке'
          : wire.reason === 'missed'
            ? 'Пропущенный звонок'
            : 'Звонок отклонён';
      this.finish(session, reason, false);
    }
  }

  private async restartIce(session: CallSession): Promise<void> {
    if (this.current !== session || !session.pc || session.phase === 'ended') return;
    if (session.restartCount >= 2) {
      this.finish(session, 'Соединение потеряно', true);
      return;
    }
    session.restartCount++;
    try {
      const offer = await session.pc.createOffer({ iceRestart: true });
      await session.pc.setLocalDescription(offer);
      session.phase = 'connecting';
      this.send(session.peer, {
        action: 'offer',
        callId: session.id,
        media: session.media,
        sdp: offer.sdp,
        name: this.identity?.name,
        video: session.video,
      });
      this.startTimer(session, CONNECT_TIMEOUT, 'failed');
      this.emit();
    } catch {
      this.finish(session, 'Соединение потеряно', true);
    }
  }

  private async handleRenegotiation(session: CallSession, wire: WireCall): Promise<void> {
    if (!session.pc || !wire.sdp) return;
    try {
      if (wire.video) session.video = true;
      await session.pc.setRemoteDescription({ type: 'offer', sdp: wire.sdp });
      await this.flushIce(session);
      const answer = await session.pc.createAnswer();
      await session.pc.setLocalDescription(answer);
      this.send(session.peer, { action: 'answer', callId: session.id, sdp: answer.sdp });
      this.emit();
    } catch {
      /* ignore renegotiation failure */
    }
  }

  async accept(): Promise<void> {
    const session = this.current;
    if (!session || session.phase !== 'incoming' || session.accepting || !session.offerSdp) return;
    session.accepting = true;
    if (!(await this.ensureLocal(session))) {
      session.accepting = false;
      this.send(session.peer, { action: 'reject', callId: session.id, reason: 'media' });
      this.finish(session, mediaError(), false);
      return;
    }
    if (this.current !== session || session.phase !== 'incoming') {
      session.accepting = false;
      for (const track of session.local?.getTracks() ?? []) track.stop();
      session.local = null;
      return;
    }
    session.accepting = false;
    session.cameraTrack = session.local?.getVideoTracks()[0] ?? null;
    this.createPeer(session);
    try {
      await session.pc!.setRemoteDescription({ type: 'offer', sdp: session.offerSdp });
      await this.flushIce(session);
      const answer = await session.pc!.createAnswer();
      await session.pc!.setLocalDescription(answer);
      this.send(session.peer, { action: 'answer', callId: session.id, sdp: answer.sdp });
      session.phase = 'connecting';
      this.startTimer(session, CONNECT_TIMEOUT, 'failed');
      this.emit();
    } catch {
      this.finish(session, 'Не удалось принять звонок', true);
    }
  }

  private async flushIce(session: CallSession): Promise<void> {
    if (!session.pc) return;
    for (const candidate of session.pendingIce.splice(0)) {
      try {
        await session.pc.addIceCandidate(candidate);
      } catch {
        /* ignore */
      }
    }
  }

  reject(): void {
    const session = this.current;
    if (!session) return;
    if (session.phase === 'incoming') {
      this.send(session.peer, { action: 'reject', callId: session.id, reason: 'declined' });
    }
    this.finish(session, 'Звонок отклонён', false);
  }

  hangup(): void {
    const session = this.current;
    if (!session) return;
    this.send(session.peer, { action: 'end', callId: session.id, reason: 'hangup' });
    this.finish(session, 'Звонок завершён', false);
  }

  toggleMute(): void {
    const session = this.current;
    if (!session?.local) return;
    session.muted = !session.muted;
    for (const track of session.local.getAudioTracks()) track.enabled = !session.muted;
    this.emit();
  }

  async toggleCamera(): Promise<void> {
    const session = this.current;
    if (!session || session.phase !== 'active' || !session.pc) return;
    if (session.cameraTrack) {
      session.cameraOff = !session.cameraOff;
      session.cameraTrack.enabled = !session.cameraOff;
      this.emit();
      return;
    }
    if (session.cameraPending) return;
    session.cameraPending = true;
    let stream: MediaStream | null = null;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: 'user' },
      });
      if (this.current !== session || session.phase !== 'active' || !session.pc) {
        for (const track of stream.getTracks()) track.stop();
        return;
      }
      const track = stream.getVideoTracks()[0];
      if (!track) return;
      session.cameraTrack = track;
      session.cameraOff = false;
      session.video = true;
      session.local?.addTrack(track);
      session.pc.addTrack(track, session.local ?? new MediaStream([track]));
      this.emit();
      await this.renegotiate(session);
    } catch {
      for (const track of stream?.getTracks() ?? []) track.stop();
      session.error = 'Нет доступа к камере.';
      this.emit();
    } finally {
      session.cameraPending = false;
      this.emit();
    }
  }

  private async renegotiate(session: CallSession): Promise<void> {
    if (!session.pc || session.phase === 'ended' || session.pc.signalingState !== 'stable') return;
    try {
      const offer = await session.pc.createOffer({
        offerToReceiveAudio: true,
        offerToReceiveVideo: true,
      });
      await session.pc.setLocalDescription(offer);
      this.send(session.peer, {
        action: 'offer',
        callId: session.id,
        media: 'audio',
        sdp: offer.sdp,
        name: this.identity?.name,
        video: session.video,
      });
      session.phase = 'connecting';
      this.startTimer(session, CONNECT_TIMEOUT, 'failed');
      this.emit();
    } catch {
      /* keep the call alive; the track simply is not sent */
    }
  }

  async toggleScreenShare(): Promise<void> {
    const session = this.current;
    if (!session || session.phase !== 'active' || !session.pc) return;
    if (session.sharingPending) return;
    if (session.screenSharing) {
      this.stopScreenShare(session);
      return;
    }
    session.sharingPending = true;
    let display: MediaStream | null = null;
    try {
      display = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
      if (this.current !== session || session.phase !== 'active' || !session.pc) {
        for (const track of display.getTracks()) track.stop();
        return;
      }
      const track = display.getVideoTracks()[0];
      if (!track) return;
      const sender = session.pc.getSenders().find((item) => item.track?.kind === 'video');
      if (sender) {
        await sender.replaceTrack(track);
      } else {
        session.local?.addTrack(track);
        session.pc.addTrack(track, session.local ?? new MediaStream([track]));
        session.video = true;
      }
      if (this.current !== session || session.phase !== 'active') {
        track.stop();
        return;
      }
      const oldVideo = session.local?.getVideoTracks()[0];
      if (session.local && oldVideo) {
        session.local.removeTrack(oldVideo);
        session.local.addTrack(track);
      }
      session.screenTrack = track;
      session.screenSharing = true;
      track.onended = () => this.stopScreenShare(session);
      this.emit();
      if (!sender) await this.renegotiate(session);
    } catch {
      for (const track of display?.getTracks() ?? []) track.stop();
      session.screenTrack?.stop();
      session.screenTrack = null;
      session.screenSharing = false;
      this.emit();
    } finally {
      session.sharingPending = false;
    }
  }

  private stopScreenShare(session: CallSession): void {
    if (!session.screenSharing) return;
    const sender = session.pc?.getSenders().find((item) => item.track?.kind === 'video');
    if (session.cameraTrack) session.cameraTrack.enabled = !session.cameraOff;
    if (sender) void sender.replaceTrack(session.cameraTrack ?? null);
    const screenVideo = session.local?.getVideoTracks()[0];
    if (session.local && screenVideo) session.local.removeTrack(screenVideo);
    if (session.local && session.cameraTrack) session.local.addTrack(session.cameraTrack);
    session.screenTrack?.stop();
    session.screenTrack = null;
    session.screenSharing = false;
    if (!session.cameraTrack) session.video = false;
    this.emit();
  }

  private finish(session: CallSession, reason: string, notifyPeer: boolean): void {
    if (this.current !== session) return;
    if (notifyPeer) {
      this.send(session.peer, { action: 'end', callId: session.id, reason: 'failed' });
    }
    if (session.timeout) clearTimeout(session.timeout);
    session.timeout = null;
    if (session.disconnectTimer) clearTimeout(session.disconnectTimer);
    session.disconnectTimer = null;
    session.pc?.close();
    session.pc = null;
    for (const track of session.local?.getTracks() ?? []) track.stop();
    session.local = null;
    session.screenTrack?.stop();
    session.screenTrack = null;
    session.screenSharing = false;
    session.cameraTrack?.stop();
    session.cameraTrack = null;
    session.phase = 'ended';
    session.error = reason;
    this.options.onEnded?.(session.id);
    this.emit();
    this.current = null;
  }

  dispose(): void {
    const session = this.current;
    if (session) {
      this.send(session.peer, { action: 'end', callId: session.id, reason: 'shutdown' });
      if (session.timeout) clearTimeout(session.timeout);
      if (session.disconnectTimer) clearTimeout(session.disconnectTimer);
      session.pc?.close();
      for (const track of session.local?.getTracks() ?? []) track.stop();
      session.screenTrack?.stop();
      session.cameraTrack?.stop();
      session.screenSharing = false;
      this.options.onEnded?.(session.id);
    }
    this.disposed = true;
    this.current = null;
    this.emit();
  }
}
