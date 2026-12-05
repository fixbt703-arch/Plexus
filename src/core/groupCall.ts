import type { CallCandidate, CallMedia, Identity } from '../types';
import type { WireCall } from './protocol';
import { shortKey } from './utils';

export type GroupCallPhase = 'outgoing' | 'incoming' | 'connecting' | 'active' | 'ended';
export type GroupPeerState =
  | 'ringing'
  | 'connecting'
  | 'connected'
  | 'failed'
  | 'declined'
  | 'left';

export interface GroupParticipant {
  pk: string;
  name: string;
  state: GroupPeerState;
  stream: MediaStream | null;
}

export interface GroupCallSnapshot {
  id: string;
  groupId: string;
  groupName: string;
  media: CallMedia;
  video: boolean;
  phase: GroupCallPhase;
  direction: 'in' | 'out';
  participants: GroupParticipant[];
  localStream: MediaStream | null;
  muted: boolean;
  cameraOff: boolean;
  screenSharing: boolean;
  startedAt: number | null;
  error?: string;
}

interface PeerSession {
  pc: RTCPeerConnection;
  stream: MediaStream;
  state: GroupPeerState;
  pendingIce: RTCIceCandidateInit[];
  restartCount: number;
  disconnectTimer: ReturnType<typeof setTimeout> | null;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
}

interface GroupSession {
  id: string;
  groupId: string;
  groupName: string;
  media: CallMedia;
  video: boolean;
  phase: GroupCallPhase;
  direction: 'in' | 'out';
  members: string[];
  initiator: string;
  roster: Map<string, string>;
  peers: Map<string, PeerSession>;
  states: Map<string, GroupPeerState>;
  pendingOffers: Map<string, string>;
  pendingIce: Map<string, RTCIceCandidateInit[]>;
  local: MediaStream | null;
  timeout: ReturnType<typeof setTimeout> | null;
  startedAt: number | null;
  muted: boolean;
  cameraOff: boolean;
  screenSharing: boolean;
  cameraTrack: MediaStreamTrack | null;
  screenTrack: MediaStreamTrack | null;
  accepting: boolean;
  sharingPending: boolean;
  cameraPending: boolean;
  error?: string;
}

interface GroupCallOptions {
  send: (peer: string, wire: WireCall) => void;
  iceServers: () => RTCIceServer[];
  onUpdate: (snapshot: GroupCallSnapshot | null) => void;
  onEnded?: (callId: string) => void;
}

const INVITE_TIMEOUT = 45_000;
const CONNECT_TIMEOUT = 35_000;

function randomCallId(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (value) => value.toString(16).padStart(2, '0')).join('');
}

export class GroupCallManager {
  private identity: Identity | null = null;
  private options: GroupCallOptions;
  private current: GroupSession | null = null;
  private disposed = false;

  constructor(options: GroupCallOptions) {
    this.options = options;
  }

  setIdentity(identity: Identity | null): void {
    this.identity = identity;
    if (!identity) this.finish('Звонок завершён', false);
  }

  snapshot(): GroupCallSnapshot | null {
    const s = this.current;
    if (!s) return null;
    const self = this.identity?.pk ?? '';
    const participants = s.members
      .filter((pk) => pk !== self)
      .map((pk) => ({
        pk,
        name: s.roster.get(pk) || 'Участник',
        state: s.states.get(pk) ?? 'ringing',
        stream: s.peers.get(pk)?.stream ?? null,
      }));
    return {
      id: s.id,
      groupId: s.groupId,
      groupName: s.groupName,
      media: s.media,
      video: s.video,
      phase: s.phase,
      direction: s.direction,
      participants,
      localStream: s.local,
      muted: s.muted,
      cameraOff: s.cameraOff,
      screenSharing: s.screenSharing,
      startedAt: s.startedAt,
      error: s.error,
    };
  }

  private emit(): void {
    if (!this.disposed) this.options.onUpdate(this.snapshot());
  }

  private wire(
    session: GroupSession,
    action: WireCall['action'],
    extra: Partial<WireCall> = {},
  ): WireCall {
    return {
      v: 1,
      t: 'call',
      action,
      callId: session.id,
      groupId: session.groupId,
      groupName: session.groupName,
      members: session.members,
      names: session.members.map((pk) => ({
        pk,
        name: session.roster.get(pk) || 'Участник',
      })),
      media: session.media,
      video: session.video,
      name: this.identity?.name,
      ...extra,
    };
  }

  private send(session: GroupSession, peer: string, wire: WireCall): void {
    this.options.send(peer, wire);
  }

  private broadcast(session: GroupSession, action: WireCall['action'], extra: Partial<WireCall> = {}): void {
    const self = this.identity?.pk;
    for (const member of session.members) {
      if (member === self) continue;
      this.send(session, member, this.wire(session, action, extra));
    }
  }

  private async ensureLocal(session: GroupSession): Promise<boolean> {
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
          /* ignore */
        }
      }
      return false;
    }
  }

  private createSession(
    id: string,
    groupId: string,
    groupName: string,
    members: string[],
    names: Array<{ pk: string; name: string }>,
    media: CallMedia,
    video: boolean,
    direction: 'in' | 'out',
  ): GroupSession {
    const roster = new Map<string, string>();
    for (const item of names) roster.set(item.pk, item.name);
    const unique = Array.from(new Set(members));
    const self = this.identity?.pk;
    const states = new Map<string, GroupPeerState>();
    for (const pk of unique) if (pk !== self) states.set(pk, 'ringing');
    return {
      id,
      groupId,
      groupName,
      media,
      video,
      phase: direction === 'out' ? 'outgoing' : 'incoming',
      direction,
      members: unique,
      initiator: direction === 'out' ? (self ?? '') : unique.find((pk) => pk !== self) ?? '',
      roster,
      peers: new Map(),
      states,
      pendingOffers: new Map(),
      pendingIce: new Map(),
      local: null,
      timeout: null,
      startedAt: null,
      muted: false,
      cameraOff: false,
      screenSharing: false,
      cameraTrack: null,
      screenTrack: null,
      accepting: false,
      sharingPending: false,
      cameraPending: false,
    };
  }

  private timer(session: GroupSession, ms: number, onTimeout: () => void): void {
    if (session.timeout) clearTimeout(session.timeout);
    session.timeout = setTimeout(() => {
      if (this.current !== session) return;
      onTimeout();
    }, ms);
  }

  private settleCall(session: GroupSession): void {
    if (this.current !== session) return;
    const self = this.identity?.pk ?? '';
    const others = session.members.filter((pk) => pk !== self);
    const pending = others.filter((pk) => {
      const state = session.states.get(pk);
      return state === 'ringing' || state === 'connecting';
    });
    const connected = others.some((pk) => session.states.get(pk) === 'connected');
    const alive = others.some((pk) => {
      const state = session.states.get(pk);
      return state === 'ringing' || state === 'connecting' || state === 'connected';
    });
    if (!alive) {
      this.finish(session.phase === 'active' ? 'Все вышли из звонка' : 'Звонок завершён', false);
      return;
    }
    if (!pending.length) {
      if (session.timeout) clearTimeout(session.timeout);
      session.timeout = null;
      return;
    }
    if (!connected) return;
    if (session.timeout) clearTimeout(session.timeout);
    session.timeout = setTimeout(() => {
      if (this.current !== session) return;
      for (const pk of pending) {
        if (session.states.get(pk) === 'connected') continue;
        session.states.set(pk, 'failed');
        const peer = session.peers.get(pk);
        if (peer) {
          peer.pc.close();
          session.peers.delete(pk);
        }
      }
      session.timeout = null;
      this.emit();
      this.settleCall(session);
    }, 15_000);
  }

  private ensurePeer(session: GroupSession, peer: string): PeerSession {
    const existing = session.peers.get(peer);
    if (existing) return existing;
    const pc = new RTCPeerConnection({ iceServers: this.options.iceServers() });
    const stream = new MediaStream();
    const state: PeerSession = {
      pc,
      stream,
      state: 'connecting',
      pendingIce: [],
      restartCount: 0,
      disconnectTimer: null,
      reconnectTimer: null,
    };
    session.peers.set(peer, state);
    session.states.set(peer, 'connecting');
    for (const track of session.local?.getTracks() ?? []) {
      if (session.screenSharing && session.screenTrack && track.kind === 'video') {
        pc.addTrack(session.screenTrack, session.local!);
      } else {
        pc.addTrack(track, session.local!);
      }
    }
    pc.onicecandidate = (event) => {
      if (!event.candidate) return;
      this.send(
        session,
        peer,
        this.wire(session, 'ice', {
          candidate: event.candidate.toJSON() as CallCandidate,
        }),
      );
    };
    pc.ontrack = (event) => {
      if (event.streams[0]) {
        for (const track of event.streams[0].getTracks()) {
          if (!stream.getTracks().some((item) => item.id === track.id)) stream.addTrack(track);
        }
      } else if (!stream.getTracks().some((item) => item.id === event.track.id)) {
        stream.addTrack(event.track);
      }
      this.emit();
    };
    pc.onconnectionstatechange = () => {
      if (this.current !== session) return;
      if (state.disconnectTimer) clearTimeout(state.disconnectTimer);
      state.disconnectTimer = null;
      if (state.reconnectTimer) clearTimeout(state.reconnectTimer);
      state.reconnectTimer = null;
      if (pc.connectionState === 'connected') {
        state.state = 'connected';
        session.states.set(peer, 'connected');
        if (!session.startedAt) session.startedAt = Date.now();
        session.phase = 'active';
        this.settleCall(session);
        this.emit();
      } else if (pc.connectionState === 'disconnected' || pc.connectionState === 'failed') {
        const initiator = (this.identity?.pk || '') < peer;
        state.disconnectTimer = setTimeout(() => {
          if (this.current !== session) return;
          if (pc.connectionState === 'connected') return;
          if (initiator) {
            void this.restartPeer(session, peer, state);
          } else {
            // The other side is responsible for the ICE restart. Give it time
            // to reconnect; otherwise fail only this participant.
            state.reconnectTimer = setTimeout(() => {
              if (this.current !== session || pc.connectionState === 'connected') return;
              state.state = 'failed';
              session.states.set(peer, 'failed');
              this.settleCall(session);
              this.emit();
            }, 12_000);
          }
        }, 5000);
        this.emit();
      }
    };
    const queued = session.pendingIce.get(peer) ?? [];
    session.pendingIce.delete(peer);
    state.pendingIce.push(...queued);
    return state;
  }

  private async createOffer(session: GroupSession, peer: string): Promise<void> {
    if (session.peers.has(peer) || session.pendingOffers.has(peer)) return;
    const state = this.ensurePeer(session, peer);
    try {
      const offer = await state.pc.createOffer({
        offerToReceiveAudio: true,
        offerToReceiveVideo: true,
      });
      await state.pc.setLocalDescription(offer);
      this.send(session, peer, this.wire(session, 'offer', { sdp: offer.sdp }));
      this.emit();
    } catch {
      session.states.set(peer, 'failed');
      this.emit();
    }
  }

  private initiateOffers(session: GroupSession): void {
    const self = this.identity?.pk;
    if (!self) return;
    for (const peer of session.members) {
      if (peer === self) continue;
      if (self < peer && !session.peers.has(peer) && !session.pendingOffers.has(peer)) {
        void this.createOffer(session, peer);
      }
    }
  }

  async start(
    groupId: string,
    groupName: string,
    members: string[],
    names: Array<{ pk: string; name: string }>,
    media: CallMedia,
  ): Promise<boolean> {
    if (this.current || !this.identity) return false;
    const session = this.createSession(
      randomCallId(),
      groupId,
      groupName,
      members,
      names,
      media,
      media === 'video',
      'out',
    );
    this.current = session;
    this.emit();
    if (!(await this.ensureLocal(session))) {
      this.finish('Нет доступа к микрофону или камере.', true);
      return false;
    }
    if (this.current !== session || session.phase !== 'outgoing') {
      for (const track of session.local?.getTracks() ?? []) track.stop();
      session.local = null;
      return false;
    }
    session.cameraTrack = session.local?.getVideoTracks()[0] ?? null;
    this.broadcast(session, 'invite');
    this.initiateOffers(session);
    this.timer(session, INVITE_TIMEOUT, () => {
      this.broadcast(session, 'leave');
      this.finish('Звонок не состоялся', false);
    });
    this.emit();
    return true;
  }

  async handleSignal(from: string, wire: WireCall): Promise<void> {
    if (!wire.groupId) return;
    const self = this.identity?.pk;
    if (!self) return;
    const members = wire.members ?? [];
    const roster = new Map<string, string>();
    for (const item of wire.names ?? []) roster.set(item.pk, item.name);
    if (wire.action === 'invite' || wire.action === 'offer') {
      if (!this.current) {
        const session = this.createSession(
          wire.callId,
          wire.groupId,
          wire.groupName || 'Групповой звонок',
          members.length ? members : [from, self],
          wire.names ?? [],
          wire.media === 'video' ? 'video' : 'audio',
          Boolean(wire.video),
          'in',
        );
        if (wire.action === 'offer' && wire.sdp) session.pendingOffers.set(from, wire.sdp);
        this.current = session;
        session.initiator = from;
        this.timer(session, INVITE_TIMEOUT, () => {
          this.broadcast(session, 'reject', { reason: 'missed' });
          this.finish('Пропущенный звонок', false);
        });
        this.emit();
        return;
      }
      if (this.current.id !== wire.callId || this.current.groupId !== wire.groupId) {
        this.options.send(from, {
          v: 1,
          t: 'call',
          action: 'reject',
          callId: wire.callId,
          groupId: wire.groupId,
          reason: 'busy',
        });
        return;
      }
    }

    const session = this.current;
    if (!session || session.id !== wire.callId || session.groupId !== wire.groupId) return;
    for (const member of members) {
      if (!session.members.includes(member)) session.members.push(member);
      if (!session.states.has(member) && member !== self) session.states.set(member, 'ringing');
    }
    for (const item of wire.names ?? []) session.roster.set(item.pk, item.name);

    if (wire.action === 'invite') {
      if (session.direction === 'in' && session.phase === 'incoming') {
        session.initiator = from;
      }
      this.emit();
      return;
    }
    if (wire.action === 'offer') {
      if (!wire.sdp) return;
      if (session.phase === 'incoming') {
        session.pendingOffers.set(from, wire.sdp);
        this.emit();
        return;
      }
      await this.answerOffer(session, from, wire.sdp);
      return;
    }
    if (wire.action === 'answer') {
      const peer = session.peers.get(from);
      if (!peer || !wire.sdp) return;
      if (peer.reconnectTimer) clearTimeout(peer.reconnectTimer);
      peer.reconnectTimer = null;
      try {
        await peer.pc.setRemoteDescription({ type: 'answer', sdp: wire.sdp });
        await this.flushIce(peer);
        if (peer.pc.connectionState === 'connected') {
          peer.state = 'connected';
          session.states.set(from, 'connected');
        } else {
          peer.state = 'connecting';
          session.states.set(from, 'connecting');
        }
        this.emit();
      } catch {
        peer.state = 'failed';
        this.emit();
      }
      return;
    }
    if (wire.action === 'ice') {
      if (!wire.candidate) return;
      const peer = session.peers.get(from);
      if (peer?.pc.remoteDescription) {
        try {
          await peer.pc.addIceCandidate(wire.candidate);
        } catch {
          /* ignore */
        }
      } else if (peer) {
        peer.pendingIce.push(wire.candidate);
      } else {
        const queue = session.pendingIce.get(from) ?? [];
        queue.push(wire.candidate);
        session.pendingIce.set(from, queue);
      }
      return;
    }
    if (wire.action === 'reject') {
      this.removePeer(session, from, 'declined');
      return;
    }
    if (wire.action === 'leave' || wire.action === 'end') {
      this.removePeer(session, from, 'left');
    }
  }

  private async restartPeer(
    session: GroupSession,
    peer: string,
    state: PeerSession,
  ): Promise<void> {
    if (this.current !== session || state.pc.connectionState === 'connected') return;
    if (state.restartCount >= 1) {
      state.state = 'failed';
      session.states.set(peer, 'failed');
      this.emit();
      return;
    }
    state.restartCount++;
    if (state.reconnectTimer) clearTimeout(state.reconnectTimer);
    try {
      const offer = await state.pc.createOffer({ iceRestart: true });
      await state.pc.setLocalDescription(offer);
      this.send(session, peer, this.wire(session, 'offer', { sdp: offer.sdp }));
      state.state = 'connecting';
      session.states.set(peer, 'connecting');
      state.reconnectTimer = setTimeout(() => {
        if (this.current !== session || state.pc.connectionState === 'connected') return;
        state.state = 'failed';
        session.states.set(peer, 'failed');
        this.settleCall(session);
        this.emit();
      }, 12_000);
      this.emit();
    } catch {
      state.state = 'failed';
      session.states.set(peer, 'failed');
      this.emit();
    }
  }

  private async answerOffer(session: GroupSession, from: string, sdp: string): Promise<void> {
    const peer = this.ensurePeer(session, from);
    if (peer.reconnectTimer) clearTimeout(peer.reconnectTimer);
    peer.reconnectTimer = null;
    try {
      await peer.pc.setRemoteDescription({ type: 'offer', sdp });
      await this.flushIce(peer);
      const answer = await peer.pc.createAnswer();
      await peer.pc.setLocalDescription(answer);
      this.send(session, from, this.wire(session, 'answer', { sdp: answer.sdp }));
      if (peer.pc.connectionState === 'connected') {
        peer.state = 'connected';
        session.states.set(from, 'connected');
      } else {
        peer.state = 'connecting';
        session.states.set(from, 'connecting');
      }
      this.emit();
    } catch {
      peer.state = 'failed';
      session.states.set(from, 'failed');
      this.emit();
    }
  }

  private async flushIce(peer: PeerSession): Promise<void> {
    for (const candidate of peer.pendingIce.splice(0)) {
      try {
        await peer.pc.addIceCandidate(candidate);
      } catch {
        /* ignore */
      }
    }
  }

  async accept(): Promise<void> {
    const session = this.current;
    if (!session || session.phase !== 'incoming' || session.accepting) return;
    session.accepting = true;
    if (session.timeout) clearTimeout(session.timeout);
    session.timeout = null;
    if (!(await this.ensureLocal(session))) {
      session.accepting = false;
      this.broadcast(session, 'reject', { reason: 'media' });
      this.finish('Нет доступа к микрофону или камере.', false);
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
    session.phase = 'connecting';
    const queued = Array.from(session.pendingOffers.entries());
    session.pendingOffers.clear();
    for (const [peer, sdp] of queued) await this.answerOffer(session, peer, sdp);
    this.initiateOffers(session);
    this.timer(session, CONNECT_TIMEOUT, () => {
      this.broadcast(session, 'leave');
      this.finish('Не удалось соединиться', false);
    });
    this.emit();
  }

  reject(): void {
    const session = this.current;
    if (!session) return;
    if (session.phase === 'incoming') {
      this.broadcast(session, 'reject', { reason: 'declined' });
    }
    this.finish('Звонок отклонён', false);
  }

  leave(): void {
    const session = this.current;
    if (!session) return;
    this.broadcast(session, 'leave');
    this.finish('Вы вышли из звонка', false);
  }

  private removePeer(session: GroupSession, peer: string, state: GroupPeerState): void {
    session.states.set(peer, state);
    const existing = session.peers.get(peer);
    if (existing) {
      existing.pc.close();
      session.peers.delete(peer);
    }
    session.pendingOffers.delete(peer);
    if (existing?.disconnectTimer) clearTimeout(existing.disconnectTimer);
    if (existing?.reconnectTimer) clearTimeout(existing.reconnectTimer);
    this.emit();
    if (
      peer === session.initiator &&
      (session.phase === 'incoming' || session.phase === 'outgoing')
    ) {
      this.finish('Звонок завершён', false);
      return;
    }
    const alive = session.members.some((member) => {
      const current = session.states.get(member);
      return (
        member !== this.identity?.pk &&
        (current === 'ringing' || current === 'connecting' || current === 'connected')
      );
    });
    if (!alive) {
      this.finish(session.phase === 'active' ? 'Все вышли из звонка' : 'Звонок завершён', false);
      return;
    }
    this.settleCall(session);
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
    if (!session || session.phase !== 'active') return;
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
      if (this.current !== session || session.phase !== 'active') {
        for (const track of stream.getTracks()) track.stop();
        return;
      }
      const track = stream.getVideoTracks()[0];
      if (!track) return;
      session.cameraTrack = track;
      session.cameraOff = false;
      session.video = true;
      session.local?.addTrack(track);
      for (const [peer, state] of session.peers) {
        if (state.pc.connectionState === 'closed') continue;
        state.pc.addTrack(track, session.local ?? new MediaStream([track]));
        void this.renegotiatePeer(session, peer, state);
      }
      this.emit();
    } catch {
      for (const track of stream?.getTracks() ?? []) track.stop();
      session.error = 'Нет доступа к камере.';
      this.emit();
    } finally {
      session.cameraPending = false;
      this.emit();
    }
  }

  private async renegotiatePeer(
    session: GroupSession,
    peer: string,
    state: PeerSession,
  ): Promise<void> {
    if (this.current !== session || state.pc.signalingState !== 'stable') return;
    try {
      const offer = await state.pc.createOffer({
        offerToReceiveAudio: true,
        offerToReceiveVideo: true,
      });
      await state.pc.setLocalDescription(offer);
      this.send(session, peer, this.wire(session, 'offer', { sdp: offer.sdp }));
      state.state = 'connecting';
      session.states.set(peer, 'connecting');
      this.emit();
    } catch {
      /* keep the participant connected with audio */
    }
  }

  async toggleScreenShare(): Promise<void> {
    const session = this.current;
    if (!session || session.phase !== 'active') return;
    if (session.sharingPending) return;
    if (session.screenSharing) {
      this.stopScreen(session);
      return;
    }
    session.sharingPending = true;
    let display: MediaStream | null = null;
    try {
      display = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
      if (this.current !== session || session.phase !== 'active') {
        for (const track of display.getTracks()) track.stop();
        return;
      }
      const track = display.getVideoTracks()[0];
      if (!track) return;
      session.screenTrack = track;
      session.screenSharing = true;
      session.video = true;
      const renegotiate: Array<[string, PeerSession]> = [];
      for (const [peer, state] of session.peers) {
        const sender = state.pc.getSenders().find((item) => item.track?.kind === 'video');
        if (sender) {
          await sender.replaceTrack(track);
        } else {
          state.pc.addTrack(track, session.local ?? new MediaStream([track]));
          renegotiate.push([peer, state]);
        }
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
      track.onended = () => this.stopScreen(session);
      this.emit();
      for (const [peer, state] of renegotiate) {
        void this.renegotiatePeer(session, peer, state);
      }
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

  private stopScreen(session: GroupSession): void {
    if (!session.screenSharing) return;
    if (session.cameraTrack) session.cameraTrack.enabled = !session.cameraOff;
    for (const peer of session.peers.values()) {
      const sender = peer.pc.getSenders().find((item) => item.track?.kind === 'video');
      if (sender) void sender.replaceTrack(session.cameraTrack ?? null);
    }
    const screenVideo = session.local?.getVideoTracks()[0];
    if (session.local && screenVideo) session.local.removeTrack(screenVideo);
    if (session.local && session.cameraTrack) session.local.addTrack(session.cameraTrack);
    session.screenTrack?.stop();
    session.screenTrack = null;
    session.screenSharing = false;
    if (!session.cameraTrack) session.video = false;
    this.emit();
  }

  private finish(reason: string, notify: boolean): void {
    const session = this.current;
    if (!session) return;
    if (notify) this.broadcast(session, 'leave');
    if (session.timeout) clearTimeout(session.timeout);
    session.timeout = null;
    for (const peer of session.peers.values()) {
      if (peer.disconnectTimer) clearTimeout(peer.disconnectTimer);
      if (peer.reconnectTimer) clearTimeout(peer.reconnectTimer);
      peer.pc.close();
    }
    session.peers.clear();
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
      this.broadcast(session, 'leave');
      if (session.timeout) clearTimeout(session.timeout);
      for (const peer of session.peers.values()) {
        if (peer.disconnectTimer) clearTimeout(peer.disconnectTimer);
        if (peer.reconnectTimer) clearTimeout(peer.reconnectTimer);
        peer.pc.close();
      }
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
