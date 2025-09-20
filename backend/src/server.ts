import express from "express";
import bodyParser from "body-parser";
import { WebSocketServer, WebSocket } from "ws";
import { spawn } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { v4 as uuidv4 } from "uuid";
import http from "http";
import cors from "cors";
import { ScenarioRequest, WSMessage } from "./types";
import { GoogleGenerativeAI } from "@google/generative-ai";
import dotenv from "dotenv";

dotenv.config();

const PORT = process.env.PORT || 3000;
const DOCKER_IMAGE = process.env.DOCKER_IMAGE || "git-sandbox";
const SESSION_TTL_MS = 1000 * 60 * 30; // 30 minutes idle
const COMMAND_TIMEOUT_MS = 10 * 1000; // 10s per git command
const MAX_OUTPUT_BYTES = 200 * 1024; // 200 KB per command
const RATE_LIMIT_WINDOW_MS = 60 * 1000; // 1 minute
const RATE_LIMIT_MAX_PER_WINDOW = 60; // 60 commands/minute

const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
if (!GEMINI_API_KEY) {
  throw new Error("GEMINI_API_KEY is not set.");
}
const genAI = new GoogleGenerativeAI(GEMINI_API_KEY);

const FORBIDDEN_PATTERNS = [
  ";",
  "&",
  "|",
  "`",
  "$(",
  ">",
  "<",
  "\u0000",
  "\r",
  "\n",
];

type Session = {
  sessionId: string;
  containerName: string;
  workspace: string;
  lastActivity: number;
  rateWindowStart: number;
  rateCount: number;
  initLogs: WSMessage[];
};
const sessions = new Map<string, Session>();

function createWorkspace(sessionId: string): string {
  const dir = path.join(os.tmpdir(), `git-scene-${sessionId}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
function removeDir(dir: string) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (err) {
    console.warn("removeDir error", (err as Error).message || err);
  }
}
function extractJSON(text: string): any {
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) throw new Error("AI did not return a JSON object");
  return JSON.parse(match[0]);
}
function splitArgs(s: string): string[] {
  const args: string[] = [];
  let cur = "";
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (!inSingle && !inDouble && /\s/.test(ch)) {
      if (cur.length) {
        args.push(cur);
        cur = "";
      }
      continue;
    }
    cur += ch;
  }
  if (cur.length) args.push(cur);
  return args;
}
function cleanupOrphanContainers() {
  const dockerPs = spawn("docker", ["ps", "-a", "--format", "{{.Names}}"]);
  let output = "";
  dockerPs.stdout.on("data", (data) => {
    output += data.toString();
  });
  dockerPs.on("close", () => {
    const containers = output
      .split("\n")
      .filter((name) => name.startsWith("git_scene_"));
    for (const name of containers) {
      if (name.trim()) {
        console.log(`Cleaning up orphaned container: ${name}`);
        spawn("docker", ["stop", name]);
      }
    }
  });
}
cleanupOrphanContainers();

// Filter out git hint lines (e.g. "hint: Using 'master'...")
function filterGitHints(output: string): string {
  return output
    .split('\n')
    .filter(line => !line.trim().startsWith('hint:'))
    .join('\n');
}

async function getScenarioCommands(description: string): Promise<string[]> {
  const prompt = `
You are a Git command scenario generator for a secure playground.

# Task:
The user will describe a Git problem they are facing (e.g., detached HEAD, merge conflict, rebase issue, untracked files, staged vs unstaged changes, stash confusion, etc.).
Your job is to generate a sequence of **safe, local-only Git commands** that creates a fresh practice repository reproducing that problem.

# User Scenario:
"${description}"

# Output Requirements:
- Output **only** a JSON object, in this exact format:
  {"commands": ["git ...", "git ...", "git ..."]}
- Do not include explanations, comments, markdown, prose, or any text outside the JSON object.
- The JSON must contain only valid Git commands, in an ordered sequence.

# Rules for Commands:
- Every command must start with "git ".
- The first command must always be \`git init\`.
- The sequence must realistically create the problem state described.
- Forbidden elements: ; & | \` $() > <, network operations, remote URLs, null bytes.
`;

  const model = genAI.getGenerativeModel({ model: "gemini-1.5-flash" });
  const result = await model.generateContent(prompt);
  const text = result.response.text();

  console.log(extractJSON(text));

  let obj;
  try {
    obj = extractJSON(text);
  } catch (e) {
    throw new Error("AI did not return valid JSON: " + text);
  }
  if (!Array.isArray(obj.commands))
    throw new Error("AI JSON missing commands array");
  if (obj.commands.length === 0) {
    throw new Error("Scenario cannot be reproduced with git commands only.");
  }

  for (const c of obj.commands) {
    if (typeof c !== "string") throw new Error("invalid command from AI");
    if (!c.trim().startsWith("git ")) {
      throw new Error("AI setup commands must start with 'git '");
    }
    for (const pat of FORBIDDEN_PATTERNS) {
      if (c.includes(pat)) throw new Error("AI produced unsafe token");
    }
    if (
      c.includes("http://") ||
      c.includes("https://") ||
      c.includes("git@") ||
      c.includes("ssh://")
    ) {
      throw new Error("AI produced network tokens (not allowed)");
    }
  }

  return obj.commands;
}

function executeGitInContainer(
  containerName: string,
  gitArgs: string[],
  timeoutMs = COMMAND_TIMEOUT_MS
) {
  return new Promise<{ stdout: string; stderr: string; code: number | null }>(
    (resolve) => {
      const dockerArgs = [
        "exec",
        "-i",
        containerName,
        "git",
        ...gitArgs.slice(1),
      ];
      const proc = spawn("docker", dockerArgs);

      let stdoutBuf = Buffer.alloc(0);
      let stderrBuf = Buffer.alloc(0);
      let finished = false;

      const killIfNeeded = () => {
        try {
          proc.kill("SIGKILL");
        } catch {}
      };

      const to = setTimeout(() => {
        if (!finished) {
          killIfNeeded();
          stderrBuf = Buffer.concat([
            stderrBuf,
            Buffer.from("\n[command timed out]\n"),
          ]);
        }
      }, timeoutMs);

      proc.stdout.on("data", (chunk: Buffer) => {
        if (stdoutBuf.length + chunk.length > MAX_OUTPUT_BYTES) {
          const r = MAX_OUTPUT_BYTES - stdoutBuf.length;
          if (r > 0) stdoutBuf = Buffer.concat([stdoutBuf, chunk.slice(0, r)]);
          killIfNeeded();
          stderrBuf = Buffer.concat([
            stderrBuf,
            Buffer.from("\n[output truncated]\n"),
          ]);
        } else {
          stdoutBuf = Buffer.concat([stdoutBuf, chunk]);
        }
      });
      proc.stderr.on("data", (chunk: Buffer) => {
        if (stderrBuf.length + chunk.length > MAX_OUTPUT_BYTES) {
          const r = MAX_OUTPUT_BYTES - stderrBuf.length;
          if (r > 0) stderrBuf = Buffer.concat([stderrBuf, chunk.slice(0, r)]);
          killIfNeeded();
          stderrBuf = Buffer.concat([
            stderrBuf,
            Buffer.from("\n[error truncated]\n"),
          ]);
        } else {
          stderrBuf = Buffer.concat([stderrBuf, chunk]);
        }
      });

      proc.on("close", (code) => {
        finished = true;
        clearTimeout(to);
        resolve({
          stdout: stdoutBuf.toString("utf8"),
          stderr: stderrBuf.toString("utf8"),
          code,
        });
      });

      proc.on("error", (err) => {
        finished = true;
        clearTimeout(to);
        resolve({
          stdout: "",
          stderr: (err && (err as Error).message) || "exec error",
          code: null,
        });
      });
    }
  );
}

const app = express();
app.use(bodyParser.json());
app.use(cors());
app.use(express.static(path.join(__dirname, "public")));

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: "/ws" });

app.post("/scenario", async (req, res) => {
  const body = req.body as ScenarioRequest;
  if (!body?.description || typeof body.description !== "string") {
    return res.status(400).json({ error: "description required" });
  }

  const sessionId = uuidv4();
  const workspace = createWorkspace(sessionId);

  // create a bare repo to act as origin (on host)
  const originBare = path.join(workspace, "origin.git");
  fs.mkdirSync(originBare, { recursive: true });
  try {
    const p = spawn("git", ["init", "--bare"], { cwd: originBare });
    await new Promise<void>((resolve, reject) => {
      p.on("close", (c) =>
        c === 0 ? resolve() : reject(new Error("git init --bare failed"))
      );
      p.on("error", reject);
    });
  } catch (e) {
    removeDir(workspace);
    return res
      .status(500)
      .json({ error: "failed to create local bare remote" });
  }

  // Ask AI for setup commands
  let commands: string[] = [];
  try {
    commands = await getScenarioCommands(body.description);
    try {
      const logLine = `[${new Date().toISOString()}] Scenario: "${
        body.description
      }"\nCommands:\n${commands.join("\n")}\n---\n`;
      fs.appendFileSync("ai_commands.log", logLine);
    } catch (e) {
      console.warn("Failed to log AI commands:", (e as Error).message);
    }
  } catch (err: any) {
    removeDir(workspace);
    return res
      .status(400)
      .json({ error: err.message || "Could not generate scenario" });
  }

  const setupScriptPath = path.join(workspace, "setup.sh");
  try {
    fs.writeFileSync(setupScriptPath, commands.join(" && "), { mode: 0o755 });
  } catch (e) {
    console.warn("couldn't write setup.sh:", (e as Error).message);
  }

  const containerName = `git_scene_${sessionId}`;
  const dockerRunArgs = [
    "run",
    "-d",
    "--rm",
    "--network",
    "none",
    "--read-only",
    "--pids-limit",
    "128",
    "--memory",
    "300m",
    "--cpus",
    "0.5",
    "-v",
    `${workspace}:/workspace:rw`,
    "-w",
    "/workspace",
    "--name",
    containerName,
    DOCKER_IMAGE,
    "sleep",
    "infinity",
  ];

  try {
    const runProc = spawn("docker", dockerRunArgs);
    await new Promise<void>((resolve, reject) => {
      runProc.on("close", (code) =>
        code === 0 ? resolve() : reject(new Error("docker run failed"))
      );
      runProc.on("error", reject);
      setTimeout(() => resolve(), 800);
    });
  } catch (e) {
    removeDir(workspace);
    return res
      .status(500)
      .json({ error: "failed to start container: " + (e as Error).message });
  }

  // ---- Run AI setup commands & collect logs ----
  const initLogs: WSMessage[] = [];
  let setupFailed = false;
  try {
    for (const cmd of commands) {
      const tokens = splitArgs(cmd);
      if (!tokens[0] || tokens[0] !== "git")
        throw new Error("setup command invalid");

      initLogs.push({ type: "input", message: `$ ${cmd}` });

      const result = await executeGitInContainer(containerName, tokens);
      // filter out git hint lines from output and error
      const filteredStdout = filterGitHints(result.stdout);
      const filteredStderr = filterGitHints(result.stderr);
      if (filteredStdout)
        initLogs.push({ type: "output", message: filteredStdout });
      if (filteredStderr)
        initLogs.push({ type: "error", message: filteredStderr });
      if (result.code !== 0) {
        setupFailed = true;
        initLogs.push({
          type: "error",
          message: `Setup command failed: ${cmd}`,
        });
        break;
      }
    }
  } catch (e) {
    setupFailed = true;
    initLogs.push({
      type: "error",
      message: "Error during scenario setup: " + (e as Error).message,
    });
  }

  // Only run fallback logic if the repo is completely broken (not a git repo at all)
  if (!setupFailed) {
    // Set user identity for commits (doesn't affect repo state)
    await executeGitInContainer(containerName, [
      "git",
      "config",
      "user.name",
      "AI Bot",
    ]).catch(() => {});
    await executeGitInContainer(containerName, [
      "git",
      "config",
      "user.email",
      "ai@example.com",
    ]).catch(() => {});

    // Ensure /workspace is a valid git repo, but DO NOT change HEAD or branch unless repo is missing entirely
    const checkRepo = await executeGitInContainer(containerName, [
      "git",
      "rev-parse",
      "--is-inside-work-tree",
    ]);
    if ((checkRepo.stdout || "").trim() !== "true") {
      // Only fallback if repo is not initialized at all
      initLogs.push({
        type: "system",
        message: "No repository found. Initializing a new one...",
      });
      await executeGitInContainer(containerName, ["git", "init", "-b", "main"]);
      await executeGitInContainer(containerName, [
        "git",
        "commit",
        "--allow-empty",
        "-m",
        "initial commit",
      ]);
      initLogs.push({
        type: "system",
        message: "Fallback repository created with an initial commit.",
      });
    }

    // Ensure repo has a remote origin, but DO NOT push or checkout branches unless required
    await executeGitInContainer(containerName, [
      "git",
      "remote",
      "add",
      "origin",
      "/workspace/origin.git",
    ]).catch(() => {});
  }

  // ---- Register session with initLogs ----
  const session: Session = {
    sessionId,
    containerName,
    workspace,
    lastActivity: Date.now(),
    rateWindowStart: Date.now(),
    rateCount: 0,
    initLogs,
  };
  sessions.set(sessionId, session);

  console.log(
    `created session ${sessionId} container=${containerName} workspace=${workspace}`
  );
  res.json({ sessionId, commands });
});

wss.on("connection", (ws: WebSocket) => {
  let currentSessionId: string | null = null;

  ws.send(
    JSON.stringify({
      type: "system",
      message: "Welcome. Send {type:'start', sessionId:'...'} to begin.",
    })
  );

  ws.on("message", async (raw) => {
    const now = Date.now();
    let parsed: WSMessage | null = null;

    try {
      parsed = JSON.parse(raw.toString()) as WSMessage;
    } catch {}

    if (parsed?.type === "start" && parsed.sessionId) {
      const s = sessions.get(parsed.sessionId);
      if (!s) {
        ws.send(
          JSON.stringify({
            type: "error",
            message: "Unknown or expired session",
          })
        );
        return;
      }
      currentSessionId = parsed.sessionId;
      s.lastActivity = now;
      ws.send(
        JSON.stringify({ type: "system", message: "Connected to scenario" })
      );

      if (!s.initLogs || s.initLogs.length === 0) {
        ws.send(
          JSON.stringify({
            type: "error",
            message:
              "This scenario could not be reproduced with git commands only.",
          })
        );
      } else {
        for (const log of s.initLogs) {
          ws.send(JSON.stringify(log));
        }
      }
      ws.send(JSON.stringify({ type: "prompt", message: "$ " }));
      return;
    }

    const cmdStr = raw.toString().trim();
    if (!currentSessionId) {
      ws.send(
        JSON.stringify({
          type: "error",
          message: "Session not started. Send start first.",
        })
      );
      return;
    }
    const session = sessions.get(currentSessionId);
    if (!session) {
      ws.send(
        JSON.stringify({ type: "error", message: "Session expired or missing" })
      );
      return;
    }

    const nowWindow = Date.now();
    if (nowWindow - session.rateWindowStart > RATE_LIMIT_WINDOW_MS) {
      session.rateWindowStart = nowWindow;
      session.rateCount = 0;
    }
    session.rateCount += 1;
    if (session.rateCount > RATE_LIMIT_MAX_PER_WINDOW) {
      ws.send(
        JSON.stringify({
          type: "error",
          message: "Rate limit exceeded. Slow down.",
        })
      );
      ws.send(JSON.stringify({ type: "prompt", message: "$ " }));
      return;
    }

    try {
      if (!cmdStr) throw new Error("empty command");
      for (const pat of FORBIDDEN_PATTERNS) {
        if (cmdStr.includes(pat)) throw new Error("forbidden token in command");
      }
      if (
        cmdStr.includes("http://") ||
        cmdStr.includes("https://") ||
        cmdStr.includes("git@") ||
        cmdStr.includes("ssh://")
      ) {
        throw new Error("network tokens not allowed");
      }
      const tokens = splitArgs(cmdStr);
      if (tokens.length === 0) throw new Error("invalid command");
      if (tokens[0] !== "git") throw new Error("only git commands allowed");
      if (cmdStr.length > 1200) throw new Error("command too long");

      ws.send(JSON.stringify({ type: "input", message: `$ ${cmdStr}` }));
      const result = await executeGitInContainer(session.containerName, tokens);
      // Filter out git hint lines from output and error before sending to frontend
      const filteredStdout = filterGitHints(result.stdout);
      const filteredStderr = filterGitHints(result.stderr);
      if (filteredStdout)
        ws.send(JSON.stringify({ type: "output", message: filteredStdout }));
      if (filteredStderr)
        ws.send(JSON.stringify({ type: "error", message: filteredStderr }));
    } catch (e: any) {
      ws.send(
        JSON.stringify({
          type: "error",
          message: e.message || "invalid command",
        })
      );
    } finally {
      session.lastActivity = Date.now();
      ws.send(JSON.stringify({ type: "prompt", message: "$ " }));
    }
  });

  ws.on("close", () => {
    if (!currentSessionId) return;
    const session = sessions.get(currentSessionId);
    if (!session) return;

    console.log(`WebSocket closed → cleaning session ${currentSessionId}`);
    try {
      spawn("docker", ["stop", session.containerName]);
    } catch (e) {
      console.warn("error stopping container:", (e as Error).message);
    }
    removeDir(session.workspace);
    sessions.delete(currentSessionId);
  });
});

setInterval(() => {
  const now = Date.now();
  for (const [id, sess] of sessions) {
    if (now - sess.lastActivity > SESSION_TTL_MS) {
      console.log("cleaning expired session", id);
      try {
        spawn("docker", ["stop", sess.containerName]);
      } catch (e) {
        console.warn(e);
      }
      removeDir(sess.workspace);
      sessions.delete(id);
    }
  }
}, 30 * 1000);

async function shutdown() {
  console.log("shutting down. cleaning sessions...");
  for (const [id, sess] of sessions) {
    try {
      spawn("docker", ["stop", sess.containerName]);
    } catch {}
    removeDir(sess.workspace);
  }
  cleanupOrphanContainers();
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
process.on("exit", shutdown);
process.on("uncaughtException", shutdown);

server.listen(PORT, () => {
  console.log(`Server listening on ${PORT}`);
});