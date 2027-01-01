// Copyright (c) 2026 Conceal Network, Conceal Devs
// SPDX-License-Identifier: BSD-3-Clause

import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_DAEMON_NODES } from "@/lib/config/config";
import {
  MAX_PLAUSIBLE_HEIGHT,
  parseDaemonHeight,
  pickPinnedHeight,
  readPinnedHeight,
  shouldWritePin,
} from "@/lib/config/release-pin.mjs";

/**
 * `npm run release:pin` guards: a refresh writes, no reachable node leaves the
 * pin untouched, a lower height is refused, and `--force` overrides the refusal.
 */

const [NODE_A, NODE_B] = DEFAULT_DAEMON_NODES;

const ok = (height: number) => ({ status: "OK", height });
const failed = (nodeUrl: string) => ({ nodeUrl, body: null, error: "fetch failed" });
const answered = (nodeUrl: string, body: unknown) => ({ nodeUrl, body });

describe("parseDaemonHeight", () => {
  it("accepts an OK status with a positive safe-integer height", () => {
    const height = parseDaemonHeight(ok(2207562));
    expect(height).toBe(2207562);
    expect(typeof height).toBe("number");
    expect(Number.isSafeInteger(height)).toBe(true);
  });

  it("rejects a non-OK or missing status", () => {
    expect(() => parseDaemonHeight({ status: "BUSY", height: 2207562 })).toThrow(/status "BUSY"/);
    expect(() => parseDaemonHeight({ height: 2207562 })).toThrow(/status "missing"/);
    expect(() => parseDaemonHeight(null)).toThrow(/status "missing"/);
  });

  it("rejects a height that is not a positive safe integer", () => {
    for (const height of [
      0,
      -5,
      2207562.5,
      "2207562",
      null,
      undefined,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
      true,
      {},
    ]) {
      expect(() => parseDaemonHeight(ok(height as number))).toThrow(/invalid height/);
    }
  });

  it("rejects a height above the plausible maximum", () => {
    for (const height of [MAX_PLAUSIBLE_HEIGHT + 1, 1_797_000_000_000, Number.MAX_SAFE_INTEGER]) {
      expect(() => parseDaemonHeight(ok(height))).toThrow(/implausible height/);
    }
  });

  it("accepts a height exactly at the plausible maximum", () => {
    expect(parseDaemonHeight(ok(MAX_PLAUSIBLE_HEIGHT))).toBe(MAX_PLAUSIBLE_HEIGHT);
  });
});

describe("readPinnedHeight", () => {
  it("reads the pinned height", () => {
    expect(readPinnedHeight('{"version":"0.1.3","heightAtVersion":2207562}')).toBe(2207562);
  });

  it("returns 0 for a missing, unparsable or invalid pin", () => {
    for (const text of [
      "",
      "not json",
      "{}",
      '{"heightAtVersion":"2207562"}',
      '{"heightAtVersion":0}',
      '{"heightAtVersion":-1}',
      '{"heightAtVersion":1.5}',
    ]) {
      expect(readPinnedHeight(text)).toBe(0);
    }
  });
});

describe("pickPinnedHeight", () => {
  it("uses the first node's valid height", () => {
    const picked = pickPinnedHeight([answered(NODE_A, ok(2207562))]);
    expect(picked.height).toBe(2207562);
    expect(picked.source).toBe(NODE_A);
    expect(picked.errors).toEqual([]);
  });

  it("falls through to the next node when the first request failed", () => {
    const picked = pickPinnedHeight([failed(NODE_A), answered(NODE_B, ok(2207562))]);
    expect(picked.height).toBe(2207562);
    expect(picked.source).toBe(NODE_B);
    expect(picked.errors).toEqual([`${NODE_A}: fetch failed`]);
  });

  it("falls through to the next node when the first answer is unusable", () => {
    const picked = pickPinnedHeight([
      answered(NODE_A, { status: "BUSY", height: 2207562 }),
      answered(NODE_B, ok(2207560)),
    ]);
    expect(picked.height).toBe(2207560);
    expect(picked.source).toBe(NODE_B);
  });

  it("falls through to the next node when the first height is implausibly high", () => {
    const picked = pickPinnedHeight([
      answered(NODE_A, ok(MAX_PLAUSIBLE_HEIGHT + 1)),
      answered(NODE_B, ok(2207560)),
    ]);
    expect(picked.height).toBe(2207560);
    expect(picked.source).toBe(NODE_B);
    expect(picked.errors).toEqual([`${NODE_A}: implausible height "10000001" (above 10000000)`]);
  });

  it("returns no height (one reason per node) when no node is usable", () => {
    const picked = pickPinnedHeight([failed(NODE_A), answered(NODE_B, ok(0))]);
    expect(picked.height).toBeNull();
    expect(picked.source).toBe("");
    expect(picked.errors).toEqual([`${NODE_A}: fetch failed`, `${NODE_B}: invalid height "0"`]);
  });

  it("returns no height when there are no outcomes at all", () => {
    expect(pickPinnedHeight([]).height).toBeNull();
  });
});

describe("shouldWritePin", () => {
  it("refreshes to a higher or equal height", () => {
    expect(shouldWritePin(2207562, 2207600)).toBe(true);
    expect(shouldWritePin(2207562, 2207562)).toBe(true);
  });

  it("refuses a lower height", () => {
    expect(shouldWritePin(2207600, 2207562)).toBe(false);
  });

  it("allows a lower height with --force", () => {
    expect(shouldWritePin(2207600, 2207562, true)).toBe(true);
  });

  it("always writes when there is no usable pin yet", () => {
    expect(shouldWritePin(0, 1)).toBe(true);
  });
});

/**
 * The script itself, end to end and offline: it runs in a temp directory (so
 * the committed `lib/config/release-pin.json` is never touched) against a
 * stubbed `fetch`, and only the daemon answers come from the test.
 */

const SCRIPT = path.join(process.cwd(), "scripts", "sync-release-pin.mjs");
const TEST_VERSION = "0.0.0-test";
// Each spawn is ~0.3 s idle but ~2.5 s under CPU contention; the per-spawn
// timeout turns a hung child into a failed test instead of a stuck run.
const SPAWN_TIMEOUT_MS = 20_000;
const LOOP_TEST_TIMEOUT_MS = 90_000;

const FETCH_STUB = `
const replies = JSON.parse(process.env.RELEASE_PIN_TEST_REPLIES);
globalThis.fetch = async (url) => {
  const reply = replies[url];
  if (!reply) throw new TypeError("fetch failed");
  return new Response(reply.text, { status: reply.status ?? 200 });
};
`;

const getHeightUrl = (nodeUrl: string) => `${nodeUrl}getheight`;
const daemonReply = (body: unknown) => ({ text: JSON.stringify(body) });
const pinText = (heightAtVersion: number) =>
  `{\n  "version": "${TEST_VERSION}",\n  "heightAtVersion": ${heightAtVersion}\n}\n`;

let workDir: string;
let pinFile: string;

beforeEach(async () => {
  workDir = await mkdtemp(path.join(tmpdir(), "release-pin-"));
  await mkdir(path.join(workDir, "lib", "config"), { recursive: true });
  await writeFile(path.join(workDir, "package.json"), JSON.stringify({ version: TEST_VERSION }));
  pinFile = path.join(workDir, "lib", "config", "release-pin.json");
  await writeFile(path.join(workDir, "fetch-stub.mjs"), FETCH_STUB);
});

afterEach(async () => {
  await rm(workDir, { recursive: true, force: true });
});

function runScript(
  replies: Record<string, { text: string; status?: number }>,
  args: string[] = [],
) {
  return spawnSync(
    process.execPath,
    ["--import", path.join(workDir, "fetch-stub.mjs"), SCRIPT, ...args],
    {
      cwd: workDir,
      encoding: "utf8",
      timeout: SPAWN_TIMEOUT_MS,
      env: { ...process.env, RELEASE_PIN_TEST_REPLIES: JSON.stringify(replies) },
    },
  );
}

/** Why a run failed, for assertion messages: the input, stderr and any spawn error. */
const details = (input: unknown, run: ReturnType<typeof runScript>) =>
  `${JSON.stringify(input)}\nexit ${run.status}${run.error ? ` (${run.error.message})` : ""}\n${run.stderr}`;

describe("scripts/sync-release-pin.mjs (offline)", () => {
  it("writes { version, heightAtVersion } plus a trailing newline from a valid node", async () => {
    const run = runScript({ [getHeightUrl(NODE_A)]: daemonReply(ok(2226900)) });
    expect(run.status).toBe(0);
    expect(await readFile(pinFile, "utf8")).toBe(pinText(2226900));
  });

  it(
    "falls through to the next node and writes an integer for every hostile answer",
    async () => {
      for (const hostile of [
        { status: "OK", height: 2226999.5 },
        { status: "OK", height: "2226999" },
        { status: "OK", height: -1 },
        { status: "OK", height: 0 },
        { status: "OK", height: null },
        { status: "BUSY", height: 2226999 },
        null,
        [],
        "a string",
      ]) {
        const run = runScript({
          [getHeightUrl(NODE_A)]: daemonReply(hostile),
          [getHeightUrl(NODE_B)]: daemonReply(ok(2226900)),
        });
        const why = details(hostile, run);
        expect(run.status, why).toBe(0);
        const pin = JSON.parse(await readFile(pinFile, "utf8"));
        expect(pin, why).toEqual({
          version: TEST_VERSION,
          heightAtVersion: 2226900,
        });
        expect(Number.isSafeInteger(pin.heightAtVersion), why).toBe(true);
      }
    },
    LOOP_TEST_TIMEOUT_MS,
  );

  it(
    "rejects a non-integer, non-positive or non-number height before writing",
    async () => {
      await writeFile(pinFile, pinText(2226800));
      for (const invalid of [
        { status: "OK", height: 2226900.5 },
        { status: "OK", height: -2226900 },
        { status: "OK", height: "2226900" },
        { status: "OK", height: null },
        { status: "OK", height: true },
        { status: "OK", height: Number.MAX_SAFE_INTEGER + 1 },
      ]) {
        const reply = daemonReply(invalid);
        const run = runScript({ [getHeightUrl(NODE_A)]: reply, [getHeightUrl(NODE_B)]: reply });
        const why = details(invalid, run);
        expect(run.status, why).toBe(1);
        expect(run.stderr, why).toMatch(/no node returned a valid height/);
        expect(await readFile(pinFile, "utf8"), why).toBe(pinText(2226800));
      }
    },
    LOOP_TEST_TIMEOUT_MS,
  );

  it("refuses a lower height, and --force overrides the refusal", async () => {
    await writeFile(pinFile, pinText(2226900));
    const replies = { [getHeightUrl(NODE_A)]: daemonReply(ok(2226800)) };

    const refused = runScript(replies);
    expect(refused.status).toBe(1);
    expect(await readFile(pinFile, "utf8")).toBe(pinText(2226900));

    const forced = runScript(replies, ["--force"]);
    expect(forced.status).toBe(0);
    expect(await readFile(pinFile, "utf8")).toBe(pinText(2226800));
  });
});
