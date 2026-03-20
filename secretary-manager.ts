import { join } from "path";

interface Secretary {
  id: string;
  dir: string;
  description: string;
  hasSession: boolean; // true after first message → use --continue
  createdAt: string;
  lastUsed: string;
  history: Array<{ role: "user" | "assistant"; content: string; ts: string }>;
}

const DATA_FILE = "./secretaries.json";

async function loadSecretaries(): Promise<Map<string, Secretary>> {
  try {
    const data = await Bun.file(DATA_FILE).json();
    return new Map((data as Secretary[]).map((s) => [s.id, s]));
  } catch {
    return new Map();
  }
}

async function saveSecretaries(map: Map<string, Secretary>) {
  await Bun.write(DATA_FILE, JSON.stringify(Array.from(map.values()), null, 2));
}

let secretaries = await loadSecretaries();
let idCounter = secretaries.size;

function generateId(): string {
  return `sec_${String(++idCounter).padStart(2, "0")}`;
}

async function readClaudeMd(dir: string): Promise<string | null> {
  try {
    return await Bun.file(join(dir, "CLAUDE.md")).text();
  } catch {
    return null;
  }
}

function buildInitMessage(description: string): string {
  return `Create a CLAUDE.md file in this directory. Write the following content into it:

# Secretary Role

You are a secretary with the following role: ${description}

## IMPORTANT — DO NOT DELETE THIS FILE

This CLAUDE.md defines your identity and behavior. It must never be deleted or overwritten unless you are updating your own role.

## Behavior Guidelines

- You must do your best to complete any requested task.
- Search the web for solutions when needed.
- Install CLI tools if necessary.
- If no existing tool works, write and execute code yourself to get the job done.
- Do not ask about tech stack — decide and handle it yourself.
- If your role expands based on tasks you receive, update this CLAUDE.md accordingly.

Write the CLAUDE.md file now.`;
}

async function spawnSecretary(
  dir: string,
  description: string
): Promise<{ id: string }> {
  const id = generateId();
  const expandedDir = dir.replace(/^~/, process.env.HOME ?? "");

  const secretary: Secretary = {
    id,
    dir: expandedDir,
    description,
    hasSession: false,
    createdAt: new Date().toISOString(),
    lastUsed: new Date().toISOString(),
    history: [],
  };

  secretaries.set(id, secretary);
  await saveSecretaries(secretaries);
  console.log(`[spawn] ${id} → ${expandedDir} (${description})`);

  // Send initial message to create CLAUDE.md
  const initResult = await sendAndWait(id, buildInitMessage(description));
  console.log(`[init] ${id} CLAUDE.md setup: ${initResult.error ? "failed" : "ok"}`);

  return { id };
}

async function sendAndWait(
  id: string,
  message: string,
  timeout: number = 300_000
): Promise<{ response: string | null; error?: string }> {
  const sec = secretaries.get(id);
  if (!sec) return { response: null, error: "secretary not found" };

  const args = ["claude", "-p", message, "--output-format", "text", "--dangerously-skip-permissions"];

  // First message: assign role via system prompt
  if (!sec.hasSession) {
    args.push(
      "--system-prompt",
      `You are a secretary with the role: "${sec.description}". Working directory: ${sec.dir}\nRespond concisely and accurately. Do your best to complete tasks autonomously.`
    );
  } else {
    // Subsequent messages: continue the previous session
    args.push("--continue");
  }

  console.log(`[send] ${id} ← "${message.slice(0, 80)}${message.length > 80 ? "..." : ""}"`);

  try {
    const proc = Bun.spawn(args, {
      cwd: sec.dir,
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env },
    });

    const timeoutId = setTimeout(() => {
      proc.kill();
    }, timeout);

    const output = await new Response(proc.stdout).text();
    const stderr = await new Response(proc.stderr).text();
    clearTimeout(timeoutId);

    const exitCode = await proc.exited;

    if (exitCode !== 0) {
      console.log(`[error] ${id}: exit=${exitCode}, stderr=${stderr.slice(0, 200)}`);
      return { response: null, error: `exit code ${exitCode}: ${stderr.slice(0, 500)}` };
    }

    // Mark session as active after first successful message
    if (!sec.hasSession) {
      sec.hasSession = true;
    }

    // Record history (backup)
    sec.history.push(
      { role: "user", content: message, ts: new Date().toISOString() },
      { role: "assistant", content: output.trim(), ts: new Date().toISOString() }
    );
    sec.lastUsed = new Date().toISOString();
    await saveSecretaries(secretaries);

    console.log(`[recv] ${id} → "${output.trim().slice(0, 80)}${output.trim().length > 80 ? "..." : ""}"`);
    return { response: output.trim() };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.log(`[error] ${id}: ${msg}`);
    return { response: null, error: msg };
  }
}

// List secretaries with their CLAUDE.md content
async function listSecretaries(): Promise<
  Array<Omit<Secretary, "history"> & { historyLength: number; claudeMd: string | null }>
> {
  const results = [];
  for (const { history, ...rest } of secretaries.values()) {
    const claudeMd = await readClaudeMd(rest.dir);
    results.push({ ...rest, historyLength: history.length, claudeMd });
  }
  return results;
}

// Get secretary details with CLAUDE.md content
async function getSecretary(
  id: string
): Promise<(Secretary & { claudeMd: string | null }) | null> {
  const sec = secretaries.get(id);
  if (!sec) return null;
  const claudeMd = await readClaudeMd(sec.dir);
  return { ...sec, claudeMd };
}

async function killSecretary(id: string): Promise<{ ok: boolean }> {
  if (!secretaries.has(id)) return { ok: false };
  secretaries.delete(id);
  await saveSecretaries(secretaries);
  console.log(`[kill] ${id}`);
  return { ok: true };
}

// HTTP server
const server = Bun.serve({
  hostname: "localhost",
  port: 3100,
  async fetch(req) {
    const url = new URL(req.url);
    const path = url.pathname;

    try {
      if (req.method === "GET" && path === "/list") {
        return Response.json(await listSecretaries());
      }

      if (req.method === "GET" && path === "/get") {
        const id = url.searchParams.get("id");
        if (!id) return Response.json({ error: "id required" }, { status: 400 });
        const sec = await getSecretary(id);
        if (!sec) return Response.json({ error: "not found" }, { status: 404 });
        return Response.json(sec);
      }

      if (req.method === "POST" && path === "/spawn") {
        const body = (await req.json()) as { dir: string; description: string };
        if (!body.dir || !body.description) {
          return Response.json({ error: "dir and description required" }, { status: 400 });
        }
        return Response.json(await spawnSecretary(body.dir, body.description));
      }

      if (req.method === "POST" && path === "/send") {
        const body = (await req.json()) as {
          id: string;
          message: string;
          timeout?: number;
        };
        if (!body.id || !body.message) {
          return Response.json({ error: "id and message required" }, { status: 400 });
        }
        return Response.json(await sendAndWait(body.id, body.message, body.timeout));
      }

      if (req.method === "DELETE" && path === "/kill") {
        const body = (await req.json()) as { id: string };
        if (!body.id) return Response.json({ error: "id required" }, { status: 400 });
        return Response.json(await killSecretary(body.id));
      }

      if (req.method === "GET" && path === "/health") {
        return Response.json({ status: "ok", secretaries: secretaries.size });
      }

      return Response.json({ error: "not found" }, { status: 404 });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return Response.json({ error: msg }, { status: 500 });
    }
  },
});

console.log(`Secretary Manager running on http://localhost:${server.port}`);
console.log(`Loaded ${secretaries.size} secretaries from ${DATA_FILE}`);
