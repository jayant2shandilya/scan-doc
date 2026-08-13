const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const PORT = Number(process.env.PORT || 3000);
const START_SCAN_MESSAGE = 'Start Scan';
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const DESKTOP_WAIT_MS = Number(process.env.DESKTOP_CONNECT_TIMEOUT_MS || 30000);
const DESKTOP_POLL_MS = 500;

const desktopClients = new Set();
const browserClients = new Set();
const scanJobs = new Map();

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://localhost:${PORT}`);

  try {
    if (req.method === 'GET' && url.pathname === '/health') {
      return sendJson(res, 200, {
        ok: true,
        desktopClients: desktopClients.size,
        browserClients: browserClients.size,
        activeJobs: scanJobs.size,
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/v1/scan/start') {
      return await handleRestScanStart(req, res);
    }

    if (req.method === 'GET' && url.pathname.startsWith('/api/v1/scan/status/')) {
      const jobId = decodeURIComponent(url.pathname.slice('/api/v1/scan/status/'.length));
      return handleRestScanStatus(jobId, res);
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'Not found' }));
  } catch (error) {
    console.error('HTTP handler error:', error.message);
    sendJson(res, 500, { ok: false, error: error.message });
  }
});

async function handleRestScanStart(req, res) {
  const body = await readJsonBody(req);
  const request = buildScanRequest(body);

  if (!request) {
    return sendJson(res, 400, {
      ok: false,
      error: 'Invalid body. Required: callbackUrl. Optional: jobId, fileName, email, pdfPassword, enableOcr, callbackFormat, launchApp.',
    });
  }

  if (!isValidHttpUrl(request.callbackUrl)) {
    return sendJson(res, 400, { ok: false, error: 'callbackUrl must be a valid http(s) URL.' });
  }

  scanJobs.set(request.jobId, {
    callbackUrl: request.callbackUrl,
    callbackFormat: request.callbackFormat,
    fileName: request.fileName,
    status: 'pending',
    createdAt: new Date().toISOString(),
  });

  let launchedApp = false;

  if (desktopClients.size === 0) {
    if (request.launchApp === false) {
      return sendJson(res, 503, {
        ok: false,
        jobId: request.jobId,
        error: 'Desktop app is not connected. Set launchApp true or start Amossys Scan.',
        desktopConnected: false,
      });
    }

    launchedApp = launchDesktopApp();

    if (!launchedApp) {
      return sendJson(res, 503, {
        ok: false,
        jobId: request.jobId,
        error: 'Could not find AmossysScan.exe. Set AMOSSYS_SCAN_EXE to the full path.',
        desktopConnected: false,
      });
    }

    const connected = await waitForDesktopClient(DESKTOP_WAIT_MS);

    if (!connected) {
      return sendJson(res, 503, {
        ok: false,
        jobId: request.jobId,
        error: 'Timed out waiting for desktop app to connect to the bridge.',
        desktopConnected: false,
        launchedApp: true,
      });
    }
  }

  const desktopMessage = JSON.stringify({
    command: START_SCAN_MESSAGE,
    jobId: request.jobId,
    fileName: request.fileName,
    email: request.email,
    pdfPassword: request.pdfPassword,
    enableOcr: request.enableOcr,
  });

  const forwardedCount = forwardStartScanToDesktopClients(desktopMessage);
  const job = scanJobs.get(request.jobId);
  job.status = forwardedCount > 0 ? 'sent_to_scanner' : 'failed';

  return sendJson(res, forwardedCount > 0 ? 202 : 503, {
    ok: forwardedCount > 0,
    jobId: request.jobId,
    status: job.status,
    callbackUrl: request.callbackUrl,
    callbackFormat: request.callbackFormat,
    forwardedToDesktopClients: forwardedCount,
    desktopConnected: desktopClients.size > 0,
    launchedApp,
    message: forwardedCount > 0
      ? 'Scan request sent. PDF will be posted to callbackUrl when the user closes the preview.'
      : 'No desktop client received the scan request.',
  });
}

function handleRestScanStatus(jobId, res) {
  if (!jobId) {
    return sendJson(res, 400, { ok: false, error: 'jobId is required' });
  }

  const job = scanJobs.get(jobId);

  if (!job) {
    return sendJson(res, 404, { ok: false, error: 'Unknown jobId', jobId });
  }

  return sendJson(res, 200, {
    ok: true,
    jobId,
    status: job.status,
    fileName: job.fileName,
    callbackUrl: job.callbackUrl,
    createdAt: job.createdAt,
    completedAt: job.completedAt || null,
  });
}

function getClientRole(requestUrl) {
  const url = new URL(requestUrl, `http://localhost:${PORT}`);
  const role = url.searchParams.get('role');

  if (role === 'desktop' || url.pathname === '/desktop') {
    return 'desktop';
  }

  if (role === 'browser' || url.pathname === '/browser') {
    return 'browser';
  }

  return null;
}

function removeClient(client) {
  desktopClients.delete(client);
  browserClients.delete(client);
}

function forwardStartScanToDesktopClients(message) {
  let forwardedCount = 0;

  for (const desktopClient of desktopClients) {
    if (sendText(desktopClient.socket, message)) {
      forwardedCount += 1;
    } else {
      desktopClients.delete(desktopClient);
    }
  }

  return forwardedCount;
}

function forwardToBrowserClients(message) {
  let forwardedCount = 0;

  for (const browserClient of browserClients) {
    if (sendText(browserClient.socket, message)) {
      forwardedCount += 1;
    } else {
      browserClients.delete(browserClient);
    }
  }

  return forwardedCount;
}

function createAcceptKey(webSocketKey) {
  return crypto
    .createHash('sha1')
    .update(webSocketKey + WS_GUID)
    .digest('base64');
}

function sendFrame(socket, payload, opcode = 0x1) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload));
  let header;

  if (body.length < 126) {
    header = Buffer.from([0x80 | opcode, body.length]);
  } else if (body.length <= 0xffff) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(body.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(body.length), 2);
  }

  return socket.write(Buffer.concat([header, body]));
}

function sendText(socket, text) {
  if (socket.destroyed || !socket.writable) {
    return false;
  }

  try {
    return sendFrame(socket, text, 0x1);
  } catch (error) {
    console.error('Unable to send WebSocket message:', error.message);
    return false;
  }
}

function sendClose(socket) {
  if (socket.destroyed || !socket.writable) {
    return;
  }

  try {
    sendFrame(socket, Buffer.alloc(0), 0x8);
    socket.end();
  } catch {
    socket.destroy();
  }
}

function parseFrame(buffer) {
  if (buffer.length < 2) {
    return null;
  }

  const firstByte = buffer[0];
  const secondByte = buffer[1];
  const opcode = firstByte & 0x0f;
  const masked = Boolean(secondByte & 0x80);
  let payloadLength = secondByte & 0x7f;
  let offset = 2;

  if (payloadLength === 126) {
    if (buffer.length < offset + 2) {
      return null;
    }
    payloadLength = buffer.readUInt16BE(offset);
    offset += 2;
  } else if (payloadLength === 127) {
    if (buffer.length < offset + 8) {
      return null;
    }
    payloadLength = Number(buffer.readBigUInt64BE(offset));
    offset += 8;
  }

  const maskOffset = offset;
  if (masked) {
    offset += 4;
  }

  const payloadEnd = offset + payloadLength;
  if (buffer.length < payloadEnd) {
    return null;
  }

  let payload = buffer.subarray(offset, payloadEnd);

  if (masked) {
    const maskingKey = buffer.subarray(maskOffset, maskOffset + 4);
    payload = Buffer.from(payload);

    for (let i = 0; i < payload.length; i += 1) {
      payload[i] ^= maskingKey[i % 4];
    }
  }

  return {
    frame: { opcode, payload },
    remaining: buffer.subarray(payloadEnd),
  };
}

function handleTextMessage(client, text) {
  if (client.role === 'desktop') {
    handleDesktopMessage(text);

    const forwardedCount = forwardToBrowserClients(text);
    console.log(`Forwarded desktop response to ${forwardedCount} browser client(s)`);
    return;
  }

  if (client.role !== 'browser') {
    return;
  }

  const request = parseBrowserRequest(text);

  if (!request) {
    sendText(client.socket, JSON.stringify({ ok: false, error: `Unsupported request: ${text}` }));
    return;
  }

  if (request.callbackUrl) {
    scanJobs.set(request.jobId, {
      callbackUrl: request.callbackUrl,
      callbackFormat: request.callbackFormat,
      fileName: request.fileName,
      status: 'sent_to_scanner',
      createdAt: new Date().toISOString(),
    });
  }

  const desktopMessage = JSON.stringify({
    command: START_SCAN_MESSAGE,
    jobId: request.jobId,
    fileName: request.fileName,
    email: request.email,
    pdfPassword: request.pdfPassword,
    enableOcr: request.enableOcr,
  });

  const forwardedCount = forwardStartScanToDesktopClients(desktopMessage);
  sendText(client.socket, JSON.stringify({
    ok: forwardedCount > 0,
    jobId: request.jobId,
    request: request.command,
    fileName: request.fileName,
    callbackUrl: request.callbackUrl,
    callbackFormat: request.callbackFormat,
    forwardedToDesktopClients: forwardedCount,
  }));
}

function buildScanRequest(body) {
  if (!body || typeof body !== 'object') {
    return null;
  }

  const callbackUrl = typeof body.callbackUrl === 'string' ? body.callbackUrl.trim() : '';

  if (!callbackUrl) {
    return null;
  }

  return {
    command: START_SCAN_MESSAGE,
    jobId: typeof body.jobId === 'string' && body.jobId.trim() ? body.jobId.trim() : createJobId(),
    fileName: typeof body.fileName === 'string' ? body.fileName : undefined,
    email: typeof body.email === 'string' ? body.email : undefined,
    pdfPassword: typeof body.pdfPassword === 'string' ? body.pdfPassword : undefined,
    enableOcr: typeof body.enableOcr === 'boolean' ? body.enableOcr : undefined,
    callbackUrl,
    callbackFormat: normalizeCallbackFormat(body.callbackFormat),
    launchApp: body.launchApp !== false,
  };
}

function parseBrowserRequest(text) {
  if (text === START_SCAN_MESSAGE) {
    return { command: START_SCAN_MESSAGE, jobId: createJobId(), launchApp: true };
  }

  try {
    const parsed = JSON.parse(text);

    if (parsed && parsed.command === START_SCAN_MESSAGE) {
      return buildScanRequest(parsed) || {
        command: START_SCAN_MESSAGE,
        jobId: typeof parsed.jobId === 'string' && parsed.jobId.trim() ? parsed.jobId.trim() : createJobId(),
        fileName: typeof parsed.fileName === 'string' ? parsed.fileName : undefined,
        email: typeof parsed.email === 'string' ? parsed.email : undefined,
        launchApp: true,
      };
    }
  } catch {
  }

  return null;
}

function normalizeCallbackFormat(callbackFormat) {
  if (callbackFormat === 'pdf' || callbackFormat === 'json') {
    return callbackFormat;
  }

  return 'json';
}

function createJobId() {
  return `scan_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
}

function handleDesktopMessage(text) {
  let message;

  try {
    message = JSON.parse(text);
  } catch {
    return;
  }

  const eventName = message.event || message.Event;
  const jobId = message.jobId || message.JobId;

  if (eventName !== 'ScanCompleted' || !jobId) {
    return;
  }

  const job = scanJobs.get(jobId);

  if (!job) {
    console.log(`Received completed scan for unknown job ${jobId}`);
    return;
  }

  job.status = 'completed';
  job.completedAt = new Date().toISOString();
  job.fileName = message.fileName || message.FileName || job.fileName;

  if (job.callbackUrl) {
    postScanResultToCallback(job.callbackUrl, message, job.callbackFormat)
      .then(() => console.log(`Posted ${job.callbackFormat} scan result for ${jobId} to callback API`))
      .catch((error) => {
        job.status = 'callback_failed';
        job.callbackError = error.message;
        console.error(`Callback failed for ${jobId}:`, error.message);
      });
  } else {
    console.log(`Scan ${jobId} completed but no callbackUrl was provided`);
  }
}

async function postScanResultToCallback(callbackUrl, message, callbackFormat = 'json') {
  const jobId = message.jobId || message.JobId;
  const fileName = message.fileName || message.FileName;
  const contentType = message.contentType || message.ContentType || 'application/pdf';
  const documentBase64 = message.documentBase64 || message.DocumentBase64;
  const pdfBuffer = Buffer.from(documentBase64, 'base64');

  if (callbackFormat === 'pdf') {
    return postPdfToCallback(callbackUrl, jobId, fileName, pdfBuffer);
  }

  return postJsonToCallback(callbackUrl, jobId, fileName, contentType, documentBase64);
}

async function postPdfToCallback(callbackUrl, jobId, fileName, pdfBuffer) {
  const response = await fetch(callbackUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${sanitizeHeaderValue(fileName || 'scan.pdf')}"`,
      'X-Scan-Job-Id': sanitizeHeaderValue(jobId),
      'X-Scan-File-Name': sanitizeHeaderValue(fileName || 'scan.pdf'),
    },
    body: pdfBuffer,
  });

  if (!response.ok) {
    throw new Error(`Callback returned HTTP ${response.status}`);
  }
}

async function postJsonToCallback(callbackUrl, jobId, fileName, contentType, documentBase64) {
  const response = await fetch(callbackUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      jobId,
      status: 'completed',
      fileName,
      contentType,
      documentBase64,
    }),
  });

  if (!response.ok) {
    throw new Error(`Callback returned HTTP ${response.status}`);
  }
}

function sanitizeHeaderValue(value) {
  return String(value || '').replace(/[\r\n"]/g, '');
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';

    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 1024 * 1024) {
        reject(new Error('Request body too large'));
        req.destroy();
      }
    });

    req.on('end', () => {
      if (!data) {
        resolve({});
        return;
      }

      try {
        resolve(JSON.parse(data));
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });

    req.on('error', reject);
  });
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function isValidHttpUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

function launchDesktopApp() {
  const exePath = resolveScanExePath();

  if (!exePath) {
    console.error('AmossysScan.exe not found. Set AMOSSYS_SCAN_EXE.');
    return false;
  }

  try {
    const child = spawn(exePath, [], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
    console.log(`Launched desktop app: ${exePath}`);
    return true;
  } catch (error) {
    console.error('Failed to launch desktop app:', error.message);
    return false;
  }
}

function resolveScanExePath() {
  if (process.env.AMOSSYS_SCAN_EXE && fs.existsSync(process.env.AMOSSYS_SCAN_EXE)) {
    return process.env.AMOSSYS_SCAN_EXE;
  }

  const candidates = [
    'C:\\Program Files\\Amossys Scan\\AmossysScan.exe',
    'C:\\Program Files (x86)\\Amossys Scan\\AmossysScan.exe',
    path.join(__dirname, '..', 'Cursor Test Scan', 'bin', 'Release', 'net8.0-windows', 'AmossysScan.exe'),
    path.join(__dirname, '..', 'Cursor Test Scan', 'bin', 'Debug', 'net8.0-windows', 'AmossysScan.exe'),
  ];

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  return null;
}

function waitForDesktopClient(timeoutMs) {
  return new Promise((resolve) => {
    const started = Date.now();

    const check = () => {
      if (desktopClients.size > 0) {
        resolve(true);
        return;
      }

      if (Date.now() - started >= timeoutMs) {
        resolve(false);
        return;
      }

      setTimeout(check, DESKTOP_POLL_MS);
    };

    check();
  });
}

server.on('upgrade', (request, socket) => {
  const role = getClientRole(request.url);
  const webSocketKey = request.headers['sec-websocket-key'];

  if (!role || !webSocketKey) {
    socket.write('HTTP/1.1 400 Bad Request\r\n\r\nConnect with role=browser or role=desktop');
    socket.destroy();
    return;
  }

  socket.write([
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${createAcceptKey(webSocketKey)}`,
    '\r\n',
  ].join('\r\n'));

  const client = { socket, role, buffer: Buffer.alloc(0) };

  if (role === 'desktop') {
    desktopClients.add(client);
    console.log('Desktop app connected');
  } else {
    browserClients.add(client);
    console.log('Browser connected');
  }

  socket.on('data', (chunk) => {
    client.buffer = Buffer.concat([client.buffer, chunk]);

    while (client.buffer.length > 0) {
      const parsed = parseFrame(client.buffer);

      if (!parsed) {
        break;
      }

      client.buffer = parsed.remaining;
      const { opcode, payload } = parsed.frame;

      if (opcode === 0x1) {
        handleTextMessage(client, payload.toString('utf8'));
      } else if (opcode === 0x8) {
        removeClient(client);
        sendClose(socket);
        break;
      } else if (opcode === 0x9) {
        sendFrame(socket, payload, 0xA);
      }
    }
  });

  socket.on('close', () => removeClient(client));
  socket.on('error', (error) => {
    if (error.code === 'ECONNABORTED' || error.code === 'ECONNRESET' || error.code === 'EPIPE') {
      console.log(`${role} disconnected`);
    } else {
      console.error(`${role} WebSocket error:`, error.message);
    }

    removeClient(client);
  });
});

server.listen(PORT, () => {
  console.log(`Amossys Scan bridge listening on http://localhost:${PORT}`);
  console.log(`REST API 1 (start scan): POST http://localhost:${PORT}/api/v1/scan/start`);
  console.log(`REST job status:          GET  http://localhost:${PORT}/api/v1/scan/status/{jobId}`);
  console.log(`Health:                   GET  http://localhost:${PORT}/health`);
  console.log(`Desktop WebSocket:        ws://localhost:${PORT}/desktop`);
  console.log(`Set AMOSSYS_SCAN_EXE if the app is not in Program Files.`);
});
