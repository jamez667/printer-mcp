#!/usr/bin/env node
// MCP server. Default: stdio (Claude Code). --http [port]: streamable HTTP on
// 127.0.0.1/mcp (Memosy winagent) and runs the timelapse recorder.
import http from 'node:http';
import readline from 'node:readline';
import { loadConfig } from './core/config.ts';
import { buildTools, createContext, callTool, type ToolResult } from './core/tools.ts';
import { TimelapseRecorder } from './core/camera.ts';

const cfg = loadConfig();
const ctx = createContext(cfg);
const tools = buildTools(ctx);
const PROTOCOL = '2025-06-18';

function toContent(r: ToolResult) {
  const content: any[] = [];
  if (r.data !== undefined) content.push({ type: 'text', text: typeof r.data === 'string' ? r.data : JSON.stringify(r.data, null, 1) });
  for (const img of r.images ?? []) content.push({ type: 'image', data: img.data.toString('base64'), mimeType: img.mimeType });
  if (!content.length) content.push({ type: 'text', text: 'ok' });
  return content;
}

async function handle(msg: any): Promise<any | null> {
  const { id, method, params } = msg;
  const reply = (result: any) => ({ jsonrpc: '2.0', id, result });
  switch (method) {
    case 'initialize':
      return reply({
        protocolVersion: params?.protocolVersion ?? PROTOCOL,
        capabilities: { tools: {} },
        serverInfo: { name: 'printer', version: '0.1.0' },
        instructions:
          `${cfg.printer_name} at ${cfg.printer_url}. Only tools ${cfg.allowed_tools.map((t) => 'T' + t).join(',')} may be used. ` +
          (cfg.notes ? cfg.notes + ' ' : '') +
          'Watching is free. Pause/cancel are free. Starting prints, heating, raw G-code and config edits ' +
          'need confirm: true — ask the user first; without it you get a preview. ' +
          'Models go in the inbox, then slice_model, then printer_upload_and_print.',
      });
    case 'ping':
      return reply({});
    case 'tools/list':
      return reply({ tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
    case 'tools/call':
      try {
        return reply({ content: toContent(await callTool(tools, params.name, params.arguments)) });
      } catch (e: any) {
        return reply({ content: [{ type: 'text', text: String(e?.message ?? e) }], isError: true });
      }
    default:
      if (id === undefined) return null; // notification
      return { jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } };
  }
}

async function handleBatch(body: any) {
  if (Array.isArray(body)) return (await Promise.all(body.map(handle))).filter(Boolean);
  return handle(body);
}

const httpIdx = process.argv.indexOf('--http');
if (httpIdx >= 0) {
  const port = Number(process.argv[httpIdx + 1]) || cfg.http_port;
  if (cfg.timelapse.enabled) {
    ctx.recorder = new TimelapseRecorder(ctx.mr, cfg.frames_dir, cfg.timelapse);
    ctx.recorder.start();
  }
  http
    .createServer(async (req, res) => {
      if (req.url !== '/mcp') return res.writeHead(404).end();
      if (req.method === 'GET') return res.writeHead(405).end(); // no server-initiated stream
      if (req.method !== 'POST') return res.writeHead(405).end();
      let raw = '';
      for await (const chunk of req) raw += chunk;
      let body;
      try {
        body = JSON.parse(raw);
      } catch {
        return res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }));
      }
      const out = await handleBatch(body);
      if (out === null || (Array.isArray(out) && !out.length)) return res.writeHead(202).end();
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(out));
    })
    .listen(port, '127.0.0.1', () => console.error(`printer-mcp http://127.0.0.1:${port}/mcp (timelapse ${ctx.recorder ? 'on' : 'off'})`));
} else {
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', async (line) => {
    if (!line.trim()) return;
    let out;
    try {
      out = await handleBatch(JSON.parse(line));
    } catch {
      out = { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } };
    }
    if (out !== null && !(Array.isArray(out) && !out.length)) process.stdout.write(JSON.stringify(out) + '\n');
  });
}
