// Zero-dependency RFC 6455 WebSocket server helper and binary live-frame
// encoder/decoder for Optical Workbench Studio.
//
// Binary live-frame wire layout:
//   Bytes 0..3:              uint32 LE `headerLen`
//   Bytes 4..4+headerLen-1:  UTF-8 JSON header `{ type:'frame', seq, ok:true, serverMs, engineMs, committed, frame:{...} }`
//   Bytes 4+headerLen..payloadStart-1: 0..3 zero padding bytes so `payloadStart = (4 + headerLen + 3) & ~3` is 4-byte aligned
//   Bytes payloadStart..end: concatenated raw Float32Array / Uint32Array buffers
//
// Every buffer reference (`rays.coordsBuf`, `rays.offsetsBuf`, `rays.wlBuf`,
// `spots.coordsBuf`, `spots.offsetsBuf`, `spots.wlBuf`, `detectors[i].gridBuf`)
// is `[byteOffset, byteLen]` relative to `payloadStart` (both multiples of 4),
// allowing zero-copy `new Float32Array(ab, payloadStart + off, len >>> 2)` and
// `new Uint32Array(ab, payloadStart + off, len >>> 2)` views in the browser.
import {createHash} from 'node:crypto';

export const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
export const OPCODE = Object.freeze({
  CONTINUATION: 0x0,
  TEXT: 0x1,
  BINARY: 0x2,
  CLOSE: 0x8,
  PING: 0x9,
  PONG: 0xa,
});
export const DEFAULT_MAX_PAYLOAD = 16 * 1024 * 1024;

/** Compute the RFC 6455 Sec-WebSocket-Accept header value. */
export function wsAcceptKey(secWebSocketKey) {
  return createHash('sha1').update(`${secWebSocketKey}${WS_GUID}`).digest('base64');
}

/** Reject an HTTP upgrade request cleanly and close the socket. */
export function rejectUpgrade(socket, status, message = '') {
  if (socket.destroyed) return;
  const reason =
    {
      400: 'Bad Request',
      403: 'Forbidden',
      404: 'Not Found',
      405: 'Method Not Allowed',
      426: 'Upgrade Required',
    }[status] ?? 'Error';
  const body = message || reason;
  const bodyBuf = Buffer.from(body, 'utf8');
  const head =
    `HTTP/1.1 ${status} ${reason}\r\n` +
    'Content-Type: text/plain; charset=utf-8\r\n' +
    `Content-Length: ${bodyBuf.byteLength}\r\n` +
    'Connection: close\r\n\r\n';
  try {
    socket.end(Buffer.concat([Buffer.from(head, 'ascii'), bodyBuf]));
  } catch {
    socket.destroy();
  }
}

/** Build the 2, 4, or 10 byte unmasked server-to-client RFC 6455 frame header. */
export function buildWsHeader(opcode, byteLength, fin = true) {
  const first = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
  if (byteLength < 126) {
    const hdr = Buffer.allocUnsafe(2);
    hdr[0] = first;
    hdr[1] = byteLength;
    return hdr;
  }
  if (byteLength < 65536) {
    const hdr = Buffer.allocUnsafe(4);
    hdr[0] = first;
    hdr[1] = 126;
    hdr.writeUInt16BE(byteLength, 2);
    return hdr;
  }
  const hdr = Buffer.allocUnsafe(10);
  hdr[0] = first;
  hdr[1] = 127;
  hdr.writeBigUInt64BE(BigInt(byteLength), 2);
  return hdr;
}

/** Encode a single unmasked server-to-client RFC 6455 frame into a Buffer. */
export function encodeWsFrame(opcode, payload = Buffer.alloc(0), {fin = true} = {}) {
  const buf = Buffer.isBuffer(payload)
    ? payload
    : typeof payload === 'string'
      ? Buffer.from(payload, 'utf8')
      : Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength);
  const hdr = buildWsHeader(opcode, buf.byteLength, fin);
  if (buf.byteLength === 0) return hdr;
  return Buffer.concat([hdr, buf], hdr.byteLength + buf.byteLength);
}

function unmaskCopy(src, mask) {
  const len = src.byteLength;
  const out = Buffer.allocUnsafe(len);
  const m0 = mask[0],
    m1 = mask[1],
    m2 = mask[2],
    m3 = mask[3];
  let i = 0;
  for (; i + 3 < len; i += 4) {
    out[i] = src[i] ^ m0;
    out[i + 1] = src[i + 1] ^ m1;
    out[i + 2] = src[i + 2] ^ m2;
    out[i + 3] = src[i + 3] ^ m3;
  }
  for (; i < len; i++) out[i] = src[i] ^ mask[i & 3];
  return out;
}

/** Lightweight RFC 6455 server-side WebSocket connection over a Node net.Socket. */
export class WebSocketConnection {
  constructor(socket, {maxPayload = DEFAULT_MAX_PAYLOAD} = {}) {
    this.socket = socket;
    this.maxPayload = maxPayload;
    this.closed = false;
    this.closeSent = false;
    this._buf = Buffer.alloc(0);
    this._fragOpcode = 0;
    this._fragChunks = [];
    this._fragBytes = 0;
    this._messageHandlers = [];
    this._closeHandlers = [];
    this._errorHandlers = [];

    socket.on('data', chunk => this._onData(chunk));
    socket.on('error', err => {
      for (const fn of this._errorHandlers) fn(err);
      this._emitClose(1006, '');
    });
    socket.on('close', () => this._emitClose(1006, ''));
    socket.on('end', () => {
      if (!this.closed) this.socket.end();
    });
  }

  get isOpen() {
    return !this.closed && !this.socket.destroyed && this.socket.writable;
  }

  onMessage(fn) {
    this._messageHandlers.push(fn);
    return this;
  }
  onClose(fn) {
    this._closeHandlers.push(fn);
    return this;
  }
  onError(fn) {
    this._errorHandlers.push(fn);
    return this;
  }

  _writeFrame(opcode, payloadBuf) {
    if (!this.isOpen) return false;
    const hdr = buildWsHeader(opcode, payloadBuf.byteLength, true);
    try {
      if (payloadBuf.byteLength === 0) {
        this.socket.write(hdr);
      } else {
        this.socket.cork();
        this.socket.write(hdr);
        this.socket.write(payloadBuf);
        this.socket.uncork();
      }
      return true;
    } catch {
      return false;
    }
  }

  sendText(text) {
    return this._writeFrame(OPCODE.TEXT, Buffer.from(String(text), 'utf8'));
  }

  sendJson(value) {
    return this.sendText(JSON.stringify(value));
  }

  sendBinary(buffer) {
    const buf = Buffer.isBuffer(buffer)
      ? buffer
      : buffer instanceof ArrayBuffer
        ? Buffer.from(buffer)
        : Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    return this._writeFrame(OPCODE.BINARY, buf);
  }

  ping(payload = Buffer.alloc(0)) {
    const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
    return this._writeFrame(OPCODE.PING, buf);
  }

  pong(payload = Buffer.alloc(0)) {
    const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
    return this._writeFrame(OPCODE.PONG, buf);
  }

  close(code = 1000, reason = '') {
    if (this.closeSent) return;
    this.closeSent = true;
    const reasonBuf = reason ? Buffer.from(reason, 'utf8').subarray(0, 123) : Buffer.alloc(0);
    const payload = Buffer.allocUnsafe(2 + reasonBuf.byteLength);
    payload.writeUInt16BE(code, 0);
    if (reasonBuf.byteLength) reasonBuf.copy(payload, 2);
    if (!this.socket.destroyed && this.socket.writable) {
      try {
        this.socket.end(encodeWsFrame(OPCODE.CLOSE, payload));
      } catch {
        this.socket.destroy();
      }
    }
    this._emitClose(code, reason);
  }

  destroy() {
    this._emitClose(1001, 'destroyed');
    if (!this.socket.destroyed) this.socket.destroy();
  }

  _emitClose(code, reason) {
    if (this.closed) return;
    this.closed = true;
    this._buf = Buffer.alloc(0);
    this._fragChunks.length = 0;
    this._fragBytes = 0;
    this._fragOpcode = 0;
    for (const fn of this._closeHandlers) {
      try {
        fn(code, reason);
      } catch {
        // Never throw out of close cleanup.
      }
    }
  }

  _failProtocol(code, reason) {
    this.close(code, reason);
    if (!this.socket.destroyed) this.socket.destroy();
  }

  _onData(chunk) {
    if (this.closed || !chunk || chunk.byteLength === 0) return;
    this._buf = this._buf.byteLength === 0 ? chunk : Buffer.concat([this._buf, chunk]);
    let offset = 0;
    const buf = this._buf;
    const total = buf.byteLength;

    while (offset + 2 <= total && !this.closed) {
      const b0 = buf[offset];
      const b1 = buf[offset + 1];
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      const len7 = b1 & 0x7f;

      if (rsv !== 0) return this._failProtocol(1002, 'Non-zero RSV bits');
      if (!masked) return this._failProtocol(1002, 'Client frames must be masked');

      let pos = offset + 2;
      let payloadLen = len7;
      if (len7 === 126) {
        if (pos + 2 > total) break;
        payloadLen = buf.readUInt16BE(pos);
        pos += 2;
      } else if (len7 === 127) {
        if (pos + 8 > total) break;
        const bigLen = buf.readBigUInt64BE(pos);
        if (bigLen > BigInt(this.maxPayload)) return this._failProtocol(1009, 'Frame too large');
        payloadLen = Number(bigLen);
        pos += 8;
      }

      if (payloadLen > this.maxPayload) return this._failProtocol(1009, 'Frame too large');
      const isControl = (opcode & 0x08) !== 0;
      if (isControl && (!fin || payloadLen > 125))
        return this._failProtocol(1002, 'Invalid control frame');

      if (pos + 4 + payloadLen > total) break;

      const mask = buf.subarray(pos, pos + 4);
      const maskedData = buf.subarray(pos + 4, pos + 4 + payloadLen);
      offset = pos + 4 + payloadLen;
      const payload = payloadLen > 0 ? unmaskCopy(maskedData, mask) : Buffer.alloc(0);

      this._dispatchFrame(fin, opcode, payload);
    }

    if (!this.closed) {
      this._buf = offset === 0 ? buf : offset >= total ? Buffer.alloc(0) : Buffer.from(buf.subarray(offset));
    }
  }

  _dispatchFrame(fin, opcode, payload) {
    if (opcode === OPCODE.PING) {
      this.pong(payload);
      return;
    }
    if (opcode === OPCODE.PONG) return;
    if (opcode === OPCODE.CLOSE) {
      let code = 1005;
      let reason = '';
      if (payload.byteLength === 1) return this._failProtocol(1002, 'Invalid close payload');
      if (payload.byteLength >= 2) {
        code = payload.readUInt16BE(0);
        reason = payload.subarray(2).toString('utf8');
      }
      this.close(code === 1005 ? 1000 : code, reason);
      return;
    }

    if (opcode === OPCODE.TEXT || opcode === OPCODE.BINARY) {
      if (this._fragOpcode !== 0) return this._failProtocol(1002, 'Nested fragmented message');
      if (fin) {
        this._deliverMessage(opcode, payload);
      } else {
        this._fragOpcode = opcode;
        this._fragChunks = [payload];
        this._fragBytes = payload.byteLength;
      }
      return;
    }

    if (opcode === OPCODE.CONTINUATION) {
      if (this._fragOpcode === 0) return this._failProtocol(1002, 'Unexpected continuation frame');
      this._fragBytes += payload.byteLength;
      if (this._fragBytes > this.maxPayload) return this._failProtocol(1009, 'Message too large');
      this._fragChunks.push(payload);
      if (fin) {
        const full = Buffer.concat(this._fragChunks, this._fragBytes);
        const origOpcode = this._fragOpcode;
        this._fragOpcode = 0;
        this._fragChunks = [];
        this._fragBytes = 0;
        this._deliverMessage(origOpcode, full);
      }
      return;
    }

    this._failProtocol(1002, `Unsupported opcode ${opcode}`);
  }

  _deliverMessage(opcode, payload) {
    const isBinary = opcode === OPCODE.BINARY;
    const data = isBinary ? payload : payload.toString('utf8');
    for (const fn of this._messageHandlers) fn(data, isBinary);
  }
}

/**
 * Validate an incoming HTTP Upgrade request per RFC 6455, write the 101
 * Switching Protocols response, disable Nagle's algorithm for low latency,
 * and return a WebSocketConnection (or null if rejected with 400).
 */
export function acceptWebSocketUpgrade(request, socket, head, options = {}) {
  const upgrade = String(request.headers.upgrade ?? '').toLowerCase();
  const connection = String(request.headers.connection ?? '').toLowerCase();
  const version = String(request.headers['sec-websocket-version'] ?? '').trim();
  const key = request.headers['sec-websocket-key'];

  if (
    request.method !== 'GET' ||
    upgrade !== 'websocket' ||
    !connection
      .split(',')
      .map(s => s.trim())
      .includes('upgrade') ||
    version !== '13' ||
    typeof key !== 'string' ||
    !key.trim()
  ) {
    rejectUpgrade(socket, 400, 'Invalid WebSocket upgrade request.');
    return null;
  }

  const accept = wsAcceptKey(key.trim());
  socket.setNoDelay(true);
  socket.setKeepAlive?.(true, 30_000);
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n` +
      '\r\n',
  );

  const ws = new WebSocketConnection(socket, options);
  if (head && head.byteLength > 0) {
    // Defer to microtask so caller can register ws.onMessage() synchronously first.
    queueMicrotask(() => ws._onData(head));
  }
  return ws;
}

// ---- Binary live-frame encoder & decoder ----

function toTypedView(value, TypedArrayCtor) {
  if (value == null) return null;
  if (value instanceof TypedArrayCtor) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  const converted = new TypedArrayCtor(value);
  return new Uint8Array(converted.buffer, converted.byteOffset, converted.byteLength);
}

/**
 * Pack a live-frame response into a single binary Buffer:
 *   [uint32 LE headerLen][UTF-8 JSON header][0..3 pad bytes][4-byte aligned binary payload]
 * Buffer descriptors (`[byteOffset, byteLen]`) are relative to `payloadStart = (4 + headerLen + 3) & ~3`.
 */
export function encodeLiveFrame({seq = null, serverMs = 0, engineMs = 0, committed = null, frame}) {
  const chunks = [];
  let payloadBytes = 0;

  const pack = (value, TypedArrayCtor) => {
    const bytes = toTypedView(value, TypedArrayCtor);
    if (bytes === null) return null;
    // Align each buffer to 4 bytes (Float32Array / Uint32Array are already multiples of 4).
    const aligned = (payloadBytes + 3) & ~3;
    if (aligned > payloadBytes) {
      chunks.push({offset: payloadBytes, bytes: new Uint8Array(aligned - payloadBytes)});
      payloadBytes = aligned;
    }
    const start = payloadBytes;
    if (bytes.byteLength > 0) chunks.push({offset: start, bytes});
    payloadBytes += bytes.byteLength;
    return [start, bytes.byteLength];
  };

  const wireFrame = {...frame};

  if (frame?.rays && typeof frame.rays === 'object') {
    const {coords, offsets, wavelengths, ...restRays} = frame.rays;
    wireFrame.rays = {
      ...restRays,
      coordsBuf: pack(coords, Float32Array),
      offsetsBuf: pack(offsets, Uint32Array),
      wlBuf: pack(wavelengths, Float32Array),
    };
  }

  if (frame?.spots && typeof frame.spots === 'object') {
    const {coords, offsets, wavelengths, ...restSpots} = frame.spots;
    wireFrame.spots = {
      ...restSpots,
      coordsBuf: pack(coords, Float32Array),
      offsetsBuf: pack(offsets, Uint32Array),
      wlBuf: pack(wavelengths, Float32Array),
    };
  }

  if (Array.isArray(frame?.detectors)) {
    wireFrame.detectors = frame.detectors.map(det => {
      if (!det || typeof det !== 'object') return det;
      const {grid, ...restDet} = det;
      return {
        ...restDet,
        gridBuf: pack(grid, Float32Array),
      };
    });
  }

  const headerObj = {
    type: 'frame',
    seq,
    ok: true,
    serverMs,
    engineMs,
    committed: committed ?? null,
    frame: wireFrame,
  };

  const headerBuf = Buffer.from(JSON.stringify(headerObj), 'utf8');
  const headerLen = headerBuf.byteLength;
  const payloadStart = (4 + headerLen + 3) & ~3;
  const out = Buffer.allocUnsafe(payloadStart + payloadBytes);

  out.writeUInt32LE(headerLen, 0);
  headerBuf.copy(out, 4);
  for (let i = 4 + headerLen; i < payloadStart; i++) out[i] = 0;

  for (const {offset, bytes} of chunks) {
    out.set(bytes, payloadStart + offset);
  }
  return out;
}

/**
 * Decode a binary live-frame buffer (Buffer, Uint8Array, or ArrayBuffer) back
 * into `{ type, seq, ok, serverMs, engineMs, committed, frame }` with typed
 * arrays (`Float32Array` / `Uint32Array`) reconstructed directly from payload.
 */
export function decodeLiveFrame(input) {
  let u8;
  if (input instanceof ArrayBuffer) {
    u8 = new Uint8Array(input);
  } else if (ArrayBuffer.isView(input)) {
    u8 = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  } else {
    throw new TypeError('decodeLiveFrame expects an ArrayBuffer, Uint8Array, or Buffer.');
  }

  if (u8.byteLength < 4) throw new RangeError('Live frame buffer too short for header length.');
  const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const headerLen = view.getUint32(0, true);
  if (4 + headerLen > u8.byteLength) throw new RangeError('Live frame header extends past buffer end.');

  const headerText = Buffer.from(u8.buffer, u8.byteOffset + 4, headerLen).toString('utf8');
  const header = JSON.parse(headerText);
  const payloadStart = (4 + headerLen + 3) & ~3;
  const payloadAvail = u8.byteLength - payloadStart;

  const sliceTyped = (desc, TypedArrayCtor) => {
    if (desc == null) return null;
    if (!Array.isArray(desc) || desc.length !== 2)
      throw new RangeError('Invalid binary buffer descriptor.');
    const [off, len] = desc;
    if (off < 0 || len < 0 || off + len > payloadAvail || (len & 3) !== 0)
      throw new RangeError(`Buffer slice [${off}, ${len}] out of bounds (${payloadAvail} available).`);
    if (len === 0) return new TypedArrayCtor(0);
    const absOffset = u8.byteOffset + payloadStart + off;
    if ((absOffset & 3) === 0) {
      return new TypedArrayCtor(u8.buffer, absOffset, len >>> 2);
    }
    // Pooled Node Buffer with non-4-byte-aligned byteOffset: copy slice into aligned ArrayBuffer.
    const aligned = new Uint8Array(len);
    aligned.set(u8.subarray(payloadStart + off, payloadStart + off + len));
    return new TypedArrayCtor(aligned.buffer);
  };

  const frame = header.frame ? {...header.frame} : header.frame;
  if (frame?.rays && typeof frame.rays === 'object') {
    const {coordsBuf, offsetsBuf, wlBuf, ...restRays} = frame.rays;
    frame.rays = {
      ...restRays,
      coords: sliceTyped(coordsBuf, Float32Array),
      offsets: sliceTyped(offsetsBuf, Uint32Array),
      wavelengths: sliceTyped(wlBuf, Float32Array),
    };
  }
  if (frame?.spots && typeof frame.spots === 'object') {
    const {coordsBuf, offsetsBuf, wlBuf, ...restSpots} = frame.spots;
    frame.spots = {
      ...restSpots,
      coords: sliceTyped(coordsBuf, Float32Array),
      offsets: sliceTyped(offsetsBuf, Uint32Array),
      wavelengths: sliceTyped(wlBuf, Float32Array),
    };
  }
  if (Array.isArray(frame?.detectors)) {
    frame.detectors = frame.detectors.map(det => {
      if (!det || typeof det !== 'object') return det;
      const {gridBuf, ...restDet} = det;
      return {
        ...restDet,
        grid: sliceTyped(gridBuf, Float32Array),
      };
    });
  }

  return {...header, frame};
}
