import type { AttachmentMeta } from '../types';
import type { WireTransfer } from './protocol';
import { createLargeFileWriter, type LargeFileWriter } from './media';

const CHUNK_SIZE = 64 * 1024;
const CONNECT_TIMEOUT = 90_000;
const BUFFER_HIGH = 4 * 1024 * 1024;
const BUFFER_LOW = 512 * 1024;
const DONE_MARKER = 'plexus-file-complete';

export type TransferPhase =
  | 'waiting'
  | 'connecting'
  | 'transferring'
  | 'done'
  | 'failed'
  | 'cancelled';

export interface TransferSnapshot {
  transferId: string;
  attachmentId: string;
  peer: string;
  direction: 'in' | 'out';
  phase: TransferPhase;
  sent: number;
  total: number;
  name: string;
  error?: string;
}

export interface TransferOptions {
  send: (peer: string, wire: WireTransfer) => void;
  iceServers: () => RTCIceServer[];
  onUpdate: (snapshot: TransferSnapshot) => void;
  onComplete: (
    peer: string,
    transferId: string,
    attachmentId: string,
    direction: 'in' | 'out',
    file: File | null,
  ) => void;
  onError?: (peer: string, transferId: string, attachmentId: string, message: string) => void;
}

interface TransferSession {
  id: string;
  attachmentId: string;
  peer: string;
  direction: 'in' | 'out';
  attachment: AttachmentMeta;
  file: File | null;
  pc: RTCPeerConnection | null;
  dc: RTCDataChannel | null;
  writer: LargeFileWriter | null;
  pendingIce: RTCIceCandidateInit[];
  sent: number;
  phase: TransferPhase;
  timer: ReturnType<typeof setTimeout> | null;
  lastUpdate: number;
  finishing: boolean;
}

function transferId(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

function snapshot(session: TransferSession): TransferSnapshot {
  return {
    transferId: session.id,
    attachmentId: session.attachmentId,
    peer: session.peer,
    direction: session.direction,
    phase: session.phase,
    sent: session.sent,
    total: session.attachment.size,
    name: session.attachment.name,
  };
}

/**
 * Direct 1:1 file transfer over an ordered WebRTC data channel. Signaling uses
 * the same encrypted relay envelopes as calls; the payload itself never goes
 * through a relay or a public storage server.
 */
export class FileTransferManager {
  private options: TransferOptions;
  private sessions = new Map<string, TransferSession>();
  private pendingAccepts = new Set<string>();
  private disposed = false;

  constructor(options: TransferOptions) {
    this.options = options;
  }

  offer(peer: string, attachment: AttachmentMeta, file: File): string {
    const id = transferId();
    const session: TransferSession = {
      id,
      attachmentId: attachment.id,
      peer,
      direction: 'out',
      attachment,
      file,
      pc: null,
      dc: null,
      writer: null,
      pendingIce: [],
      sent: 0,
      phase: 'waiting',
      timer: null,
      lastUpdate: 0,
      finishing: false,
    };
    this.sessions.set(id, session);
    this.emit(session);
    this.send(peer, {
      action: 'invite',
      transferId: id,
      attachmentId: attachment.id,
      size: attachment.size,
      name: attachment.name,
      mime: attachment.mime,
      kind: attachment.kind,
    });
    session.timer = setTimeout(() => {
      if (session.phase === 'waiting' || session.phase === 'connecting') {
        this.fail(session, 'Получатель не ответил на передачу файла.');
      }
    }, CONNECT_TIMEOUT);
    return id;
  }

  async accept(peer: string, attachmentId: string): Promise<boolean> {
    const session = this.findIncoming(peer, attachmentId);
    if (!session) {
      // The invite can arrive slightly after the message because both are
      // separate relay events. Remember the click and accept automatically.
      this.pendingAccepts.add(`${peer}:${attachmentId}`);
      return true;
    }
    if (session.phase !== 'waiting') return false;
    this.createPeer(session);
    this.send(session.peer, {
      action: 'accept',
      transferId: session.id,
      attachmentId: session.attachmentId,
      size: session.attachment.size,
    });
    session.phase = 'connecting';
    this.emit(session);
    return true;
  }

  decline(peer: string, attachmentId: string): void {
    const session = this.findIncoming(peer, attachmentId);
    if (!session) return;
    this.send(session.peer, {
      action: 'decline',
      transferId: session.id,
      attachmentId: session.attachmentId,
    });
    this.close(session, 'cancelled');
  }

  cancel(transferId: string): void {
    const session = this.sessions.get(transferId);
    if (!session) return;
    this.send(session.peer, {
      action: 'cancel',
      transferId: session.id,
      attachmentId: session.attachmentId,
    });
    this.close(session, 'cancelled');
  }

  snapshotFor(peer: string, attachmentId: string): TransferSnapshot | null {
    for (const session of this.sessions.values()) {
      if (session.peer === peer && session.attachmentId === attachmentId) return snapshot(session);
    }
    return null;
  }

  async handleSignal(from: string, wire: WireTransfer): Promise<void> {
    if (this.disposed) return;
    let session = this.sessions.get(wire.transferId);
    if (!session) {
      if (wire.action !== 'invite') return;
      const attachment: AttachmentMeta = {
        id: wire.attachmentId,
        kind: wire.kind ?? 'file',
        name: wire.name ?? 'Файл',
        size: wire.size ?? 0,
        mime: wire.mime ?? 'application/octet-stream',
        chunks: 1,
        transport: 'p2p',
      };
      session = {
        id: wire.transferId,
        attachmentId: wire.attachmentId,
        peer: from,
        direction: 'in',
        attachment,
        file: null,
        pc: null,
        dc: null,
        writer: null,
        pendingIce: [],
        sent: 0,
        phase: 'waiting',
        timer: null,
        lastUpdate: 0,
        finishing: false,
      };
      this.sessions.set(session.id, session);
      this.emit(session);
      if (this.pendingAccepts.delete(`${from}:${wire.attachmentId}`)) {
        void this.accept(from, wire.attachmentId);
      }
      return;
    }
    if (session.peer !== from) return;

    switch (wire.action) {
      case 'invite':
        return;
      case 'accept':
        if (session.direction !== 'out') return;
        this.createPeer(session);
        await this.createOffer(session);
        return;
      case 'decline':
        this.close(session, 'cancelled');
        return;
      case 'offer':
        if (!wire.sdp) return;
        if (!session.pc) this.createPeer(session);
        if (!session.pc) return;
        await this.setRemote(session, wire.sdp, 'offer');
        return;
      case 'answer':
        if (!wire.sdp || session.direction !== 'out') return;
        await this.setRemote(session, wire.sdp, 'answer');
        return;
      case 'ice':
        if (!wire.candidate) return;
        if (session.pc?.remoteDescription) {
          await session.pc.addIceCandidate(wire.candidate).catch(() => undefined);
        } else {
          session.pendingIce.push(wire.candidate);
        }
        return;
      case 'cancel':
      case 'complete':
        this.close(session, wire.action === 'complete' ? 'done' : 'cancelled');
        return;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.pendingAccepts.clear();
    for (const session of this.sessions.values()) {
      if (session.direction === 'out' && (session.phase === 'waiting' || session.phase === 'connecting')) {
        this.send(session.peer, {
          action: 'cancel',
          transferId: session.id,
          attachmentId: session.attachmentId,
        });
      }
      this.cleanup(session);
    }
    this.sessions.clear();
  }

  private findIncoming(peer: string, attachmentId: string): TransferSession | null {
    for (const session of this.sessions.values()) {
      if (
        session.peer === peer &&
        session.attachmentId === attachmentId &&
        session.direction === 'in'
      ) {
        return session;
      }
    }
    return null;
  }

  private send(peer: string, wire: Omit<WireTransfer, 'v' | 't'>): void {
    if (this.disposed) return;
    this.options.send(peer, { v: 1, t: 'xfer', ...wire });
  }

  private createPeer(session: TransferSession): void {
    if (session.pc) return;
    const pc = new RTCPeerConnection({ iceServers: this.options.iceServers() });
    session.pc = pc;
    pc.onicecandidate = (event) => {
      if (!event.candidate) return;
      this.send(session.peer, {
        action: 'ice',
        transferId: session.id,
        attachmentId: session.attachmentId,
        candidate: {
          candidate: event.candidate.candidate,
          sdpMid: event.candidate.sdpMid,
          sdpMLineIndex: event.candidate.sdpMLineIndex,
          usernameFragment: event.candidate.usernameFragment,
        },
      });
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
        if (!session.finishing) this.fail(session, 'WebRTC-соединение для файла потеряно.');
      }
    };
    if (session.direction === 'out') {
      const dc = pc.createDataChannel('plexus-file', { ordered: true });
      this.attachChannel(session, dc);
    } else {
      pc.ondatachannel = (event) => this.attachChannel(session, event.channel);
    }
  }

  private async createOffer(session: TransferSession): Promise<void> {
    if (!session.pc || session.direction !== 'out') return;
    try {
      const offer = await session.pc.createOffer();
      await session.pc.setLocalDescription(offer);
      this.send(session.peer, {
        action: 'offer',
        transferId: session.id,
        attachmentId: session.attachmentId,
        sdp: offer.sdp ?? '',
        size: session.attachment.size,
      });
    } catch {
      this.fail(session, 'Не удалось начать WebRTC-передачу файла.');
    }
  }

  private async setRemote(
    session: TransferSession,
    sdp: string,
    type: RTCSdpType,
  ): Promise<void> {
    if (!session.pc) return;
    try {
      await session.pc.setRemoteDescription({ type, sdp });
      for (const candidate of session.pendingIce.splice(0)) {
        await session.pc.addIceCandidate(candidate).catch(() => undefined);
      }
      if (type === 'offer') {
        const answer = await session.pc.createAnswer();
        await session.pc.setLocalDescription(answer);
        this.send(session.peer, {
          action: 'answer',
          transferId: session.id,
          attachmentId: session.attachmentId,
          sdp: answer.sdp ?? '',
          size: session.attachment.size,
        });
      }
    } catch {
      this.fail(session, 'Не удалось согласовать WebRTC-соединение.');
    }
  }

  private attachChannel(session: TransferSession, dc: RTCDataChannel): void {
    session.dc = dc;
    dc.binaryType = 'arraybuffer';
    session.phase = 'connecting';
    this.emit(session);
    dc.onopen = () => {
      if (session.direction === 'out') {
        void this.stream(session);
      } else {
        session.phase = 'transferring';
        this.emit(session);
      }
    };
    dc.onmessage = (event) => {
      if (session.direction === 'in') void this.receive(session, event.data);
    };
    dc.onerror = () => this.fail(session, 'Ошибка канала передачи файла.');
    dc.onclose = () => {
      if (session.phase !== 'done' && session.phase !== 'failed') {
        this.fail(session, 'Канал передачи файла закрылся.');
      }
    };
  }

  private async stream(session: TransferSession): Promise<void> {
    const file = session.file;
    const dc = session.dc;
    if (!file || !dc) return;
    session.phase = 'transferring';
    this.emit(session);
    try {
      let offset = 0;
      while (offset < file.size) {
        if (dc.readyState !== 'open') throw new Error('DataChannel closed');
        await this.waitForBuffer(dc);
        const end = Math.min(file.size, offset + CHUNK_SIZE);
        const chunk = await file.slice(offset, end).arrayBuffer();
        dc.send(chunk);
        offset = end;
        session.sent = offset;
        this.emitThrottled(session);
      }
      dc.send(DONE_MARKER);
      session.finishing = true;
    } catch {
      this.fail(session, 'Не удалось передать файл.');
    }
  }

  private async receive(session: TransferSession, data: unknown): Promise<void> {
    try {
      if (typeof data === 'string') {
        if (data !== DONE_MARKER) return;
        if (session.writer) {
          const file = await session.writer.close();
          session.writer = null;
          session.phase = 'done';
          session.finishing = true;
          this.emit(session);
          this.send(session.peer, {
            action: 'complete',
            transferId: session.id,
            attachmentId: session.attachmentId,
            size: session.attachment.size,
          });
          this.options.onComplete(
            session.peer,
            session.id,
            session.attachmentId,
            'in',
            file,
          );
          this.cleanup(session);
        }
        return;
      }
      if (!(data instanceof ArrayBuffer)) return;
      if (!session.writer) {
        session.writer = await createLargeFileWriter(
          session.attachmentId,
          session.attachment.mime,
        );
      }
      const bytes = new Uint8Array(data);
      await session.writer.write(bytes);
      session.sent += bytes.byteLength;
      session.phase = 'transferring';
      this.emitThrottled(session);
    } catch {
      this.fail(session, 'Не удалось сохранить полученный файл.');
    }
  }

  private async waitForBuffer(dc: RTCDataChannel): Promise<void> {
    if (dc.bufferedAmount < BUFFER_HIGH) return;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        dc.removeEventListener('bufferedamountlow', onLow);
        reject(new Error('Buffer timeout'));
      }, 30_000);
      const onLow = (): void => {
        clearTimeout(timer);
        dc.removeEventListener('bufferedamountlow', onLow);
        resolve();
      };
      dc.bufferedAmountLowThreshold = BUFFER_LOW;
      dc.addEventListener('bufferedamountlow', onLow);
    });
  }

  private emitThrottled(session: TransferSession): void {
    const now = Date.now();
    if (now - session.lastUpdate < 120 && session.sent < session.attachment.size) return;
    session.lastUpdate = now;
    this.emit(session);
  }

  private emit(session: TransferSession): void {
    this.options.onUpdate(snapshot(session));
  }

  private fail(session: TransferSession, message: string): void {
    if (session.phase === 'done' || session.phase === 'failed') return;
    session.phase = 'failed';
    this.emit(session);
    this.options.onError?.(session.peer, session.id, session.attachmentId, message);
    this.cleanup(session);
  }

  private close(session: TransferSession, phase: TransferPhase): void {
    if (session.phase === 'done' || session.phase === 'failed') return;
    session.phase = phase;
    this.emit(session);
    this.cleanup(session);
  }

  private cleanup(session: TransferSession): void {
    if (session.timer) clearTimeout(session.timer);
    session.timer = null;
    try {
      session.writer?.abort().catch(() => undefined);
    } catch {
      /* ignore */
    }
    session.writer = null;
    try {
      session.dc?.close();
    } catch {
      /* ignore */
    }
    session.dc = null;
    try {
      session.pc?.close();
    } catch {
      /* ignore */
    }
    session.pc = null;
    this.sessions.delete(session.id);
  }
}
