import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { mountKnowledgeImageV5 } from '@knolo/core';
import { sha256Hex } from './rules.mjs';

const execFileAsync = promisify(execFile);

export const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const KNOLO_BOX_BIN = path.join(ROOT_DIR, 'node_modules', '@knolo', 'box', 'bin', 'knolo-box.mjs');
export const KNOLO_CLI_BIN = path.join(ROOT_DIR, 'node_modules', '@knolo', 'cli', 'bin', 'knolo.mjs');
export const KNOLO_MCP_BIN = path.join(ROOT_DIR, 'node_modules', '@knolo', 'mcp', 'bin', 'knolo-mcp.mjs');

export async function runNode(scriptPath, args, cwd = ROOT_DIR) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [scriptPath, ...args], {
      cwd,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    });
    return { ok: true, code: 0, stdout, stderr };
  } catch (error) {
    return {
      ok: false,
      code: typeof error.code === 'number' ? error.code : 1,
      stdout: error.stdout ?? '',
      stderr: error.stderr ?? error.message ?? '',
    };
  }
}

export async function buildAndExportEdition({ notesDir, editionKey, expectedChunkCount, workDir }) {
  const edWork = path.join(workDir, `build-${editionKey}`);
  const grokHome = path.join(edWork, 'grok');
  const boxOutput = path.join(edWork, 'box');
  const exportDir = path.join(edWork, 'export');
  await mkdir(grokHome, { recursive: true });

  const boxConfigPath = path.join(edWork, 'box.config.json');
  const boxConfig = {
    grokHome,
    output: boxOutput,
    agentId: 'clearing-verifier',
    agents: ['clearing-verifier'],
    scopes: {
      files: { roots: [notesDir] },
      skills: { roots: [] },
      memory: { roots: [] },
      transcripts: { roots: [] },
    },
  };
  await writeFile(boxConfigPath, `${JSON.stringify(boxConfig, null, 2)}\n`, 'utf8');

  const buildRes = await runNode(KNOLO_BOX_BIN, ['build', '--config', boxConfigPath], edWork);
  if (!buildRes.ok) {
    throw new Error(`knolo-box build (${editionKey}) failed (exit ${buildRes.code}): ${buildRes.stderr || buildRes.stdout}`);
  }

  const exportRes = await runNode(
    KNOLO_BOX_BIN,
    ['export', '--config', boxConfigPath, '--out', exportDir, '--license', 'Apache-2.0'],
    edWork
  );
  if (!exportRes.ok) {
    throw new Error(`knolo-box export (${editionKey}) failed (exit ${exportRes.code}): ${exportRes.stderr || exportRes.stdout}`);
  }

  const exportReport = JSON.parse(await readFile(path.join(exportDir, 'export-report.json'), 'utf8'));
  assert.equal(exportReport.ok, true, `${editionKey}: export-report ok must be true`);
  assert.equal(exportReport.license, 'Apache-2.0', `${editionKey}: export license must be Apache-2.0`);
  assert.deepEqual(exportReport.findings, [], `${editionKey}: public export must have zero findings`);
  assert.deepEqual(exportReport.overrides, [], `${editionKey}: public export must have zero overrides`);
  assert.equal(exportReport.images.length, 1, `${editionKey}: export must emit exactly 1 image`);
  assert.equal(exportReport.images[0].scope, 'files', `${editionKey}: exported scope must be files`);

  const exportedPackPath = path.join(exportDir, 'files.v5');
  const bytes = await readFile(exportedPackPath);
  const sha256 = sha256Hex(bytes);
  const mounted = mountKnowledgeImageV5(bytes);
  const policyJson = await readFile(path.join(boxOutput, 'policy.json'), 'utf8');

  assert.equal(sha256, exportReport.images[0].sha256, `${editionKey}: sha256 must match export report`);
  assert.equal(mounted.stateRoot, exportReport.images[0].stateRoot, `${editionKey}: stateRoot must match export report`);
  if (typeof expectedChunkCount === 'number') {
    assert.equal(
      mounted.objects.length,
      expectedChunkCount,
      `${editionKey}: expected ${expectedChunkCount} chunks, got ${mounted.objects.length}`
    );
  }

  return {
    editionKey,
    exportedPackPath,
    bytes,
    sha256,
    stateRoot: mounted.stateRoot,
    chunks: mounted.objects.length,
    policyJson,
    exportReport,
  };
}

export class StdioMcpClient {
  constructor(configPath) {
    this.child = spawn(process.execPath, [KNOLO_MCP_BIN, '--config', configPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = '';
    this.stderr = '';

    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (chunk) => {
      this.buffer += chunk;
      let idx;
      while ((idx = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, idx).trim();
        this.buffer = this.buffer.slice(idx + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id !== undefined && this.pending.has(msg.id)) {
          const entry = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.error) {
            entry.reject(new Error(`MCP error ${msg.error.code}: ${msg.error.message}`));
          } else {
            entry.resolve(msg.result);
          }
        }
      }
    });

    this.child.stdin.on('error', () => {
      // Ignore EPIPE if child terminated before write flushed; exit handler rejects pending calls
    });

    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (chunk) => {
      this.stderr += chunk;
    });

    this.child.on('error', (error) => {
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error(`knolo-mcp spawn error: ${error.message}`));
      }
      this.pending.clear();
    });

    this.child.on('exit', (code) => {
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error(`knolo-mcp exited early (code ${code}): ${this.stderr}`));
      }
      this.pending.clear();
    });
  }

  request(method, params = {}, timeoutMs = 20_000) {
    if (this.child.exitCode !== null) {
      return Promise.reject(new Error(`knolo-mcp already exited (code ${this.child.exitCode}): ${this.stderr}`));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request "${method}" timed out after ${timeoutMs}ms. stderr: ${this.stderr}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  notify(method, params = {}) {
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }

  async callTool(name, args = {}) {
    const result = await this.request('tools/call', { name, arguments: args });
    if (result?.isError) {
      const text = result.content?.map((c) => c.text).join('\n') ?? 'unknown tool error';
      throw new Error(`MCP tool ${name} error: ${text}`);
    }
    const text = result?.content?.find((c) => c.type === 'text')?.text;
    assert.ok(typeof text === 'string' && text.length > 0, `MCP tool ${name} returned empty content`);
    return JSON.parse(text);
  }

  async close() {
    if (this.child.exitCode !== null) return;
    await new Promise((resolve) => {
      const killer = setTimeout(() => {
        try {
          this.child.kill();
        } catch {
          // ignore
        }
        resolve();
      }, 3000);
      this.child.once('exit', () => {
        clearTimeout(killer);
        resolve();
      });
      try {
        this.child.stdin.end();
      } catch {
        // ignore
      }
    });
  }
}

export async function cliReceiptVerify(bundlePath, packPath) {
  const res = await runNode(KNOLO_CLI_BIN, ['receipt', 'verify', bundlePath, '--pack', packPath]);
  let json = null;
  try {
    json = JSON.parse(res.stdout);
  } catch {
    json = null;
  }
  return { ...res, json };
}

export async function cliReceiptCite(bundlePath, packPath) {
  const res = await runNode(KNOLO_CLI_BIN, ['receipt', 'cite', bundlePath, '--pack', packPath]);
  let json = null;
  try {
    json = JSON.parse(res.stdout);
  } catch {
    json = null;
  }
  return { ...res, json };
}

export async function cliReceiptExport({ receiptId, mcpConfigPath, outPath, redact = true }) {
  const args = ['receipt', 'export', receiptId, '--config', mcpConfigPath, '--out', outPath];
  if (redact) args.push('--redact');
  return runNode(KNOLO_CLI_BIN, args);
}
