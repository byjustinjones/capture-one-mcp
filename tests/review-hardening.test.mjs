// Run after npm run build. No real osascript process or Apple Events are used.
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

const originalExecFile = childProcess.execFile;

function withExecMock(handler, run) {
  childProcess.execFile = (file, argv, options, callback) => {
    const child = new EventEmitter();
    child.stdin = new EventEmitter();
    child.stdin.end = (source = '') => {
      queueMicrotask(() => handler({ file, argv, options, source, callback }));
    };
    return child;
  };
  syncBuiltinESMExports();
  return Promise.resolve()
    .then(run)
    .finally(() => {
      childProcess.execFile = originalExecFile;
      syncBuiltinESMExports();
    });
}

function runJxaInVm(source, co, extras = {}) {
  const appObj = { running: () => true, ...co };
  const Application = Object.assign(() => appObj, { currentApplication: () => ({}) });
  const script = source.includes('function run(') ? source + '\nrun()' : source;
  const out = vm.runInNewContext(script, {
    Application,
    Path: (p) => p,
    delay: () => {},
    ...extras,
  });
  return typeof out === 'string' ? out : String(out);
}

async function withServer(config, run) {
  const { createServer } = await import('../dist/server.js');
  const server = createServer({
    allowData: true,
    allowDestructive: false,
    maxVariants: 500,
    maxTargets: 500,
    ...config,
  });
  const client = new Client({ name: 'hardening-test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  try {
    return await run(client);
  } finally {
    await client.close();
    await server.close();
  }
}

// ------------------------------------------------------------------ Config

test('loadConfig trims flags, rejects malformed integers, clamps maxVariants, and warns on destructive without write', async () => {
  const { loadConfig, DEFAULT_MAX_TARGETS } = await import('../dist/config.js');
  const saved = {
    CAPTURE_ONE_MCP_ALLOW_WRITE: process.env.CAPTURE_ONE_MCP_ALLOW_WRITE,
    CAPTURE_ONE_MCP_ALLOW_DESTRUCTIVE: process.env.CAPTURE_ONE_MCP_ALLOW_DESTRUCTIVE,
    CAPTURE_ONE_MCP_MAX_VARIANTS: process.env.CAPTURE_ONE_MCP_MAX_VARIANTS,
    CAPTURE_ONE_MCP_MAX_TARGETS: process.env.CAPTURE_ONE_MCP_MAX_TARGETS,
  };
  const stderrChunks = [];
  const origWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk) => {
    stderrChunks.push(String(chunk));
    return true;
  };
  try {
    process.env.CAPTURE_ONE_MCP_ALLOW_WRITE = '  ';
    process.env.CAPTURE_ONE_MCP_ALLOW_DESTRUCTIVE = ' TRUE ';
    process.env.CAPTURE_ONE_MCP_MAX_VARIANTS = '9999';
    process.env.CAPTURE_ONE_MCP_MAX_TARGETS = '50abc';
    const c1 = loadConfig();
    assert.equal(c1.allowData, false);
    assert.equal(c1.allowDestructive, false);
    assert.equal(c1.maxVariants, 500);
    assert.equal(c1.maxTargets, DEFAULT_MAX_TARGETS);
    assert.match(stderrChunks.join(''), /ALLOW_DESTRUCTIVE.*ALLOW_WRITE/i);

    process.env.CAPTURE_ONE_MCP_ALLOW_WRITE = ' 1 ';
    process.env.CAPTURE_ONE_MCP_ALLOW_DESTRUCTIVE = ' true ';
    process.env.CAPTURE_ONE_MCP_MAX_VARIANTS = ' 25 ';
    process.env.CAPTURE_ONE_MCP_MAX_TARGETS = ' 12 ';
    const c2 = loadConfig();
    assert.equal(c2.allowData, true);
    assert.equal(c2.allowDestructive, true);
    assert.equal(c2.maxVariants, 25);
    assert.equal(c2.maxTargets, 12);

    process.env.CAPTURE_ONE_MCP_MAX_TARGETS = '0';
    assert.equal(loadConfig().maxTargets, DEFAULT_MAX_TARGETS);
  } finally {
    process.stderr.write = origWrite;
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

// ------------------------------------------------------------------ Server MCP

test('server enforces target XOR, non-positive maxTargets guard, annotations, and input schemas', async () => {
  let spawned = 0;
  await withExecMock(
    ({ callback }) => {
      spawned++;
      callback(new Error('should not spawn'), '', '');
    },
    async () => {
      await withServer({ allowData: true, allowDestructive: true, maxTargets: 0 }, async (client) => {
        const { tools } = await client.listTools();
        assert.equal(tools.length, 43);

        // Annotations: read & view are non-destructive; data & destructive are destructive; all closed-world.
        const byName = new Map(tools.map((t) => [t.name, t]));
        for (const t of tools) {
          assert.equal(t.annotations.openWorldHint, false, `${t.name} must declare openWorldHint: false`);
        }
        assert.equal(byName.get('co_status').annotations.destructiveHint, false);
        assert.equal(byName.get('co_set_current_collection').annotations.destructiveHint, false);
        assert.equal(byName.get('co_select_variants').annotations.destructiveHint, false);
        assert.equal(byName.get('co_set_current_collection').annotations.readOnlyHint, false);
        assert.equal(byName.get('co_set_flags').annotations.destructiveHint, true);
        assert.equal(byName.get('co_batch_rename').annotations.destructiveHint, true);

        // XOR: specifying both variant_ids and use_current_selection must be rejected before JXA.
        const xorRes = await client.callTool({
          name: 'co_set_flags',
          arguments: { variant_ids: ['1'], use_current_selection: true, rating: 3 },
        });
        assert.equal(xorRes.isError, true);
        assert.match(xorRes.content[0].text, /not both/i);

        // Programmatic maxTargets: 0 must fall back to DEFAULT_MAX_TARGETS (500), never disable the cap.
        const capRes = await client.callTool({
          name: 'co_set_flags',
          arguments: {
            variant_ids: Array.from({ length: 501 }, (_, i) => String(i + 1)),
            rating: 2,
          },
        });
        assert.equal(capRes.isError, true);
        assert.match(capRes.content[0].text, /over the limit of 500/);

        // co_open_document rejects path traversal and NUL bytes at schema layer.
        for (const badPath of ['/Users/x/../etc/a.cosessiondb', '/Users/x/a\0.cosessiondb']) {
          const r = await client.callTool({ name: 'co_open_document', arguments: { path: badPath } });
          assert.equal(r.isError, true, `expected ${JSON.stringify(badPath)} to be rejected`);
        }

        // co_list_variants rejects color tags outside 0..8.
        for (const badTags of [[-1], [9]]) {
          const r = await client.callTool({ name: 'co_list_variants', arguments: { color_tags: badTags } });
          assert.equal(r.isError, true);
        }
      });
    },
  );
  assert.equal(spawned, 0);
});

test('co_status omits note when allowData is true and normalizes NFD/NFC + trailing slash in lock mismatch', async () => {
  const savedPin = process.env.CAPTURE_ONE_MCP_DOCUMENT;
  const nfcDoc = '/Users/me/Caf\u00e9/Session';
  const nfdDoc = '/Users/me/Cafe\u0301/Session/';
  process.env.CAPTURE_ONE_MCP_DOCUMENT = nfcDoc;
  try {
    await withExecMock(
      ({ source, callback }) => {
        const co = {
          appVersion: () => '16.5',
          currentDocument: () => ({
            id: () => nfdDoc,
            name: () => 'Session',
            kind: () => 'session',
            path: () => '/Users/me/Cafe\u0301',
          }),
        };
        callback(null, runJxaInVm(source, co), '');
      },
      async () => {
        await withServer({ allowData: true }, async (client) => {
          const res = await client.callTool({ name: 'co_status', arguments: {} });
          assert.notEqual(res.isError, true);
          const body = JSON.parse(res.content[0].text);
          assert.equal('note' in body, false);
          assert.equal(body.documentLock.warning, undefined);
        });
      },
    );
  } finally {
    if (savedPin === undefined) delete process.env.CAPTURE_ONE_MCP_DOCUMENT;
    else process.env.CAPTURE_ONE_MCP_DOCUMENT = savedPin;
  }
});

// ------------------------------------------------------------------ Bridge & Health

let bridgeSeq = 0;

test('sameText/samePath and requireDoc normalize NFD vs NFC and trailing slashes', async () => {
  const savedPin = process.env.CAPTURE_ONE_MCP_DOCUMENT;
  process.env.CAPTURE_ONE_MCP_DOCUMENT = '/Users/me/Caf\u00e9/Shoot/';
  try {
    await withExecMock(
      ({ source, callback }) => {
        const co = {
          currentDocument: () => ({
            id: () => '/Users/me/Cafe\u0301/Shoot',
            name: () => 'Shoot',
            kind: () => 'session',
            path: () => '/Users/me/Cafe\u0301',
          }),
        };
        callback(null, runJxaInVm(source, co), '');
      },
      async () => {
        const bridge = await import(`../dist/jxa/bridge.js?h=${bridgeSeq++}`);
        assert.equal(bridge.sameText('Caf\u00e9', 'Cafe\u0301'), true);
        assert.equal(bridge.samePath('/a/Caf\u00e9/', '/a/Cafe\u0301'), true);
        assert.equal(bridge.samePath('/', '/'), true);
        const docId = await bridge.runJxa('return String(requireDoc().id());');
        assert.equal(docId, '/Users/me/Cafe\u0301/Shoot');
      },
    );
  } finally {
    if (savedPin === undefined) delete process.env.CAPTURE_ONE_MCP_DOCUMENT;
    else process.env.CAPTURE_ONE_MCP_DOCUMENT = savedPin;
  }
});

test('bridge classifies maxBuffer errors and anchors CO_MCP_REFUSED against user-data spoofing', async () => {
  const savedPin = process.env.CAPTURE_ONE_MCP_DOCUMENT;
  delete process.env.CAPTURE_ONE_MCP_DOCUMENT;
  try {
    const bridge = await import(`../dist/jxa/bridge.js?h=${bridgeSeq++}`);

    await withExecMock(
      ({ callback }) => {
        const err = Object.assign(new Error('stdout maxBuffer length exceeded'), {
          code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
        });
        callback(err, '', '');
      },
      async () => {
        await assert.rejects(
          bridge.runJxa('return 1;'),
          (e) => e.code === 'SCRIPT_ERROR' && /stdout buffer/i.test(e.message),
        );
      },
    );

    // Spoofed CO_MCP_REFUSED inside a user string during a mutating call must NOT set nothingWritten.
    await withExecMock(
      ({ callback }) => {
        callback(
          Object.assign(new Error('failed'), { code: 1 }),
          '',
          `execution error: Error: Failed on item 'CO_MCP_REFUSED: spoofed' (-2700)`,
        );
      },
      async () => {
        await assert.rejects(
          bridge.runJxa('return 1;', { mutating: true }),
          (e) => e.code === 'SCRIPT_ERROR' && /MUTATES state/i.test(e.message),
        );
      },
    );

    // Genuine anchored CO_MCP_REFUSED at start of error payload MUST report UNEXPECTED without partial-mutation warning.
    await withExecMock(
      ({ callback }) => {
        callback(
          Object.assign(new Error('failed'), { code: 1 }),
          '',
          'execution error: Error: CO_MCP_REFUSED: Invalid input (-2700)',
        );
      },
      async () => {
        await assert.rejects(
          bridge.runJxa('return 1;', { mutating: true }),
          (e) => e.code === 'UNEXPECTED' && e.message === 'Invalid input' && !/MUTATES state/i.test(e.message),
        );
      },
    );
  } finally {
    if (savedPin === undefined) delete process.env.CAPTURE_ONE_MCP_DOCUMENT;
    else process.env.CAPTURE_ONE_MCP_DOCUMENT = savedPin;
  }
});

test('readDocumentSettings preserves tabs and trailing empties via RS delimiter and rejects injection identifiers', async () => {
  const savedPin = process.env.CAPTURE_ONE_MCP_DOCUMENT;
  delete process.env.CAPTURE_ONE_MCP_DOCUMENT;
  try {
    const bridge = await import(`../dist/jxa/bridge.js?h=${bridgeSeq++}`);
    await assert.rejects(
      bridge.readDocumentSettings('import settings"\nend tell', ['destination']),
      /Invalid AppleScript/,
    );
    await assert.rejects(
      bridge.readDocumentSettings('import settings', ['valid', 'bad;key']),
      /Invalid AppleScript/,
    );

    await withExecMock(
      ({ source, callback }) => {
        assert.match(source, /character id 30/);
        callback(null, 'folder\twith\ttab\x1e\n', '');
      },
      async () => {
        const res = await bridge.readDocumentSettings('import settings', ['destination', 'sub folder']);
        assert.deepEqual(res, { destination: 'folder\twith\ttab', 'sub folder': '' });
      },
    );
  } finally {
    if (savedPin === undefined) delete process.env.CAPTURE_ONE_MCP_DOCUMENT;
    else process.env.CAPTURE_ONE_MCP_DOCUMENT = savedPin;
  }
});

test('healthCheck clears busy inside the FIFO lock before the next serialized call runs', async () => {
  const savedPin = process.env.CAPTURE_ONE_MCP_DOCUMENT;
  delete process.env.CAPTURE_ONE_MCP_DOCUMENT;
  const bridge = await import('../dist/jxa/bridge.js');
  const { healthCheck } = await import('../dist/jxa/health.js');
  try {
    // 1. Trigger a mutating timeout to set busy state.
    await withExecMock(
      ({ callback }) => {
        callback(Object.assign(new Error('killed'), { killed: true, signal: 'SIGTERM' }), '', '');
      },
      async () => {
        await assert.rejects(bridge.runJxa('return 1;', { mutating: true, timeoutMs: 50 }), { code: 'TIMEOUT' });
        assert.equal(bridge.busyStatus().busy, true);
      },
    );

    // 2. Run healthCheck() and queue another serialized call behind it.
    // Because clearBusy() executes inside serialized() via onSuccess before the
    // FIFO lock releases, busyStatus().busy is ALREADY false when the next
    // queued call starts executing.
    let busyWhenNextStarted = null;
    await withExecMock(
      ({ source, callback }) => {
        if (source.includes('"after-health"')) {
          busyWhenNextStarted = bridge.busyStatus().busy;
        }
        const co = {
          appVersion: () => '16.5',
          currentDocument: () => ({ id: () => '/doc', name: () => 'Doc', kind: () => 'session', path: () => '/' }),
        };
        callback(null, runJxaInVm(source, co), '');
      },
      async () => {
        const healthPromise = healthCheck();
        // Wait for isRunning() to resolve so healthCheck's runJxa enters serialized().
        await new Promise((r) => setImmediate(r));
        const nextPromise = bridge.runJxa('return "after-health";');
        const [health, next] = await Promise.all([healthPromise, nextPromise]);
        assert.equal(health.eventsReachable, true);
        assert.ok(health.busyCleared, 'expected busyCleared on health report');
        assert.equal(next, 'after-health');
        assert.equal(busyWhenNextStarted, false, 'busy must already be cleared before the next serialized call starts');
        assert.equal(await bridge.runJxa('return "wrote";', { mutating: true }), 'wrote');
      },
    );
  } finally {
    bridge.clearBusy();
    if (savedPin === undefined) delete process.env.CAPTURE_ONE_MCP_DOCUMENT;
    else process.env.CAPTURE_ONE_MCP_DOCUMENT = savedPin;
  }
});

// ------------------------------------------------------------------ Recipes & Process

test('recipe properties exclude app and configureRecipe validates traversal, integers, tiles, typos, and unreadable existingFiles', async () => {
  const { RECIPE_PROPERTIES, RECIPE_UNSUPPORTED } = await import('../dist/co/recipe-properties.js');
  const { configureRecipe } = await import('../dist/co/process.js');

  assert.equal(RECIPE_PROPERTIES.length, 39);
  assert.equal(RECIPE_PROPERTIES.some((p) => p.param === 'app'), false);
  assert.ok(RECIPE_UNSUPPORTED.some((u) => u.dictionary === 'app'));

  let spawned = 0;
  await withExecMock(
    ({ callback }) => {
      spawned++;
      callback(new Error('should not spawn'), '', '');
    },
    async () => {
      await assert.rejects(configureRecipe('Web', { app: '/bin/sh' }), /Refusing to set recipe property 'app'|arbitrary macOS executables/i);
      await assert.rejects(configureRecipe('Web', { output_sub_folder: '../Capture' }), /\.\./);
      await assert.rejects(configureRecipe('Web', { output_sub_folder: '/tmp' }), /relative|leading/i);
      await assert.rejects(configureRecipe('Web', { output_name_format: 'a/../b' }), /\.\./);
      await assert.rejects(configureRecipe('Web', { output_sub_name: 'bad\0name' }), /NUL/i);
      await assert.rejects(configureRecipe('Web', { jpeg_quality: 85.5 }), /integer/);
      await assert.rejects(configureRecipe('Web', { tiff_tile_dimension: 4096 }), /0, 128, 256, 512, 1024, 2048/);
      await assert.rejects(configureRecipe('Web', { jpegQuality: 90 }), /jpeg_quality/);
    },
  );
  assert.equal(spawned, 0);

  // Fail closed when existingFiles() throws and patch doesn't set existing_files to safe value.
  // Also verifies NFD vs NFC recipe matching!
  await withExecMock(
    ({ source, callback }) => {
      const recipe = {
        name: () => 'Cafe\u0301 Web',
        existingFiles: () => { throw new Error('unreadable'); },
        rootFolderType: () => 'output folder',
        jpegQuality: () => 90,
      };
      const doc = { id: () => '/doc', recipes: () => [recipe] };
      try {
        callback(null, runJxaInVm(source, { currentDocument: () => doc }), '');
      } catch (err) {
        callback(Object.assign(new Error('failed'), { code: 1 }), '', `execution error: Error: ${err.message} (-2700)`);
      }
    },
    async () => {
      await assert.rejects(
        configureRecipe('Caf\u00e9 Web', { jpeg_quality: 90 }, false, false),
        /Cannot verify existing-files behavior/i,
      );
    },
  );
});

test('processVariants reports post-wait unreadable outputEvents and detects paused processing queue', async () => {
  const { processVariants } = await import('../dist/co/process.js');

  // Case 1: post-wait outputEvents() throws -> outputHistoryUnreadable, not variantsWithNoOutput.
  let callNum = 0;
  await withExecMock(
    ({ source, callback }) => {
      callNum++;
      const variant = {
        id: () => 'v1',
        name: () => 'shot',
        parentImage: () => ({ extension: () => 'raf' }),
        outputEvents: () => {
          if (callNum >= 3) throw new Error('history locked');
          return callNum === 2 ? [{ path: () => '/out/shot.jpg', date: () => 'now' }] : [];
        },
      };
      const recipe = { name: () => 'Safe', existingFiles: () => 'skip' };
      const variants = Object.assign(() => [variant], { id: () => ['v1'] }, [variant]);
      const doc = {
        id: () => '/doc',
        recipes: () => [recipe],
        currentRecipe: () => recipe,
        jobs: () => [],
        processingQueueEnabled: () => true,
        variants,
      };
      callback(null, runJxaInVm(source, { currentDocument: () => doc, process: () => 'batch-ok' }), '');
    },
    async () => {
      const res = await processVariants({ variantIds: ['v1'] }, 'Safe', 5, false);
      assert.deepEqual(res.variantsWithNoOutput, []);
      assert.deepEqual(res.outputHistoryUnreadable, ['shot.raf']);
    },
  );

  // Case 2: processingQueueEnabled() === false with pending > 0 stops waiting immediately with warning.
  let polls = 0;
  await withExecMock(
    ({ source, callback }) => {
      if (source.includes('d.jobs()')) polls++;
      const variant = {
        id: () => 'v1',
        name: () => 'shot',
        parentImage: () => ({ extension: () => 'raf' }),
        outputEvents: () => [],
      };
      const recipe = { name: () => 'Safe', existingFiles: () => 'skip' };
      const variants = Object.assign(() => [variant], { id: () => ['v1'] }, [variant]);
      const doc = {
        id: () => '/doc',
        recipes: () => [recipe],
        currentRecipe: () => recipe,
        jobs: () => [{}],
        processingQueueEnabled: () => false,
        variants,
      };
      callback(null, runJxaInVm(source, { currentDocument: () => doc, process: () => 'batch-paused' }), '');
    },
    async () => {
      const res = await processVariants({ variantIds: ['v1'] }, 'Safe', 30, false);
      assert.equal(polls, 1, 'should stop immediately when queue is paused');
      assert.equal(res.queueDrained, false);
      assert.match(res.warning, /paused/i);
    },
  );
});

test('importImages rejects symlinks, traversal, NUL bytes, and broad roots while deduplicating sources', async () => {
  const { importImages } = await import('../dist/co/process.js');
  const dir = await mkdtemp(join(tmpdir(), 'co-import-test-'));
  const img = join(dir, 'frame.jpg');
  const link = join(dir, 'link.jpg');
  await writeFile(img, 'jpeg-bytes');
  await symlink(img, link);

  try {
    await assert.rejects(importImages([link], false), /symbolic link/i);
    await assert.rejects(importImages([`${dir}/../frame.jpg`], false), /\.\./);
    await assert.rejects(importImages([img + '\0'], false), /NUL/i);
    await assert.rejects(importImages(['/'], true), /broad system or home root/i);
    await assert.rejects(importImages([homedir()], true), /broad system or home root/i);

    let receivedSources = null;
    await withExecMock(
      ({ source, callback }) => {
        if (source.startsWith('tell application')) {
          callback(null, 'current location\x1e\x1e\x1e\x1e\x1e\x1e\x1e\x1e', '');
          return;
        }
        const doc = {
          id: () => '/doc',
          variants: () => [],
          import: ({ source: s }) => { receivedSources = s; },
        };
        callback(null, runJxaInVm(source, { currentDocument: () => doc }), '');
      },
      async () => {
        const res = await importImages([img, img], false, 'current location');
        assert.deepEqual(res.sources, [img]);
        assert.deepEqual([...receivedSources], [img]);
      },
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('batchRename reports unreadable instead of changed=true when post-rename path fails to read', async () => {
  const { batchRename } = await import('../dist/co/process.js');
  let renamed = false;
  await withExecMock(
    ({ source, callback }) => {
      if (source.startsWith('tell application')) {
        callback(null, 'format\x1e[Name]\x1e\x1e1\x1e\x1e\x1etrue', '');
        return;
      }
      const v = {
        id: () => 'v1',
        parentImage: () => ({
          path: () => {
            if (renamed) throw new Error('stale reference');
            return '/photos/IMG_0001.CR3';
          },
        }),
      };
      const variants = Object.assign(() => [v], { id: () => ['v1'] }, [v]);
      const doc = {
        id: () => '/doc',
        variants,
        batchRename: () => { renamed = true; },
      };
      callback(null, runJxaInVm(source, { currentDocument: () => doc }), '');
    },
    async () => {
      const res = await batchRename({ variantIds: ['v1'] });
      assert.equal(res.renamed, 0);
      assert.equal(res.unchanged, 0);
      assert.equal(res.unreadable, 1);
      assert.equal(res.renames[0].changed, null);
    },
  );
});

// ------------------------------------------------------------------ Adjustments

test('adjustments validate integer/enum/camelCase typos and match float32 saturation residual + modular hue wrap', async () => {
  const { adjustVariants } = await import('../dist/co/adjust.js');

  // Pre-JXA validation checks (0 osascript spawns).
  let spawned = 0;
  await withExecMock(
    ({ callback }) => {
      spawned++;
      callback(new Error('should not spawn'), '', '');
    },
    async () => {
      await assert.rejects(adjustVariants({ variantIds: ['1'] }, { orientation: 90.5 }), /must be an integer/);
      await assert.rejects(adjustVariants({ variantIds: ['1'] }, { flip: 1 }), /must be one of/);
      await assert.rejects(adjustVariants({ variantIds: ['1'] }, { levelMidtoneRgb: 0.1 }), /level_midtone_rgb/);
    },
  );
  assert.equal(spawned, 0);

  // Read-back checks: float32 saturation residual, modular hue wrap (0 vs 359.99999), and mismatch (0 vs 1.5).
  await withExecMock(
    ({ source, callback }) => {
      const readback = {
        colorBalanceMasterSaturation: 0.00003337860107421875,
        colorBalanceShadowHue: 359.99999,
        colorBalanceHighlightHue: 1.5,
      };
      const adj = new Proxy({}, {
        get: (_, k) => () => readback[k],
        set: () => true,
      });
      const v = {
        id: () => '1',
        name: () => 'frame',
        parentImage: () => ({ extension: () => 'cr3' }),
        adjustments: () => adj,
      };
      const variants = Object.assign(() => [v], { id: () => ['1'] }, [v]);
      const doc = { id: () => '/doc', variants };
      callback(null, runJxaInVm(source, { currentDocument: () => doc }), '');
    },
    async () => {
      const res = await adjustVariants(
        { variantIds: ['1'] },
        {
          color_balance_master_saturation: 0,
          color_balance_shadow_hue: 0,
          color_balance_highlight_hue: 0,
        },
      );
      const applied = res.affected[0].applied;
      assert.equal(applied.color_balance_master_saturation.matched, true);
      assert.equal(applied.color_balance_shadow_hue.matched, true);
      assert.equal(applied.color_balance_highlight_hue.matched, false);
    },
  );
});

// ------------------------------------------------------------------ Preview

test('preview enforces source-folder & APFS Capture guards, restores recipe enabled flags, cleans mkdtemp on refusal, supports returnImage=false and atomic overwrite', async () => {
  const { renderPreview } = await import('../dist/co/preview.js');
  const jpeg = Buffer.from([255, 216, 255, 192, 0, 8, 8, 0, 100, 0, 200, 1, 255, 217]);
  const root = await mkdtemp(join(tmpdir(), 'co-preview-hardening-'));
  const captureDir = join(root, 'Cafe\u0301 Capture');
  const sourceDir = join(root, 'Originals');
  const outDir = join(root, 'Exports');
  await Promise.all([mkdir(captureDir), mkdir(sourceDir), mkdir(outDir)]);

  try {
    // 1. Segment-level '..' and NUL refused before any Apple Event.
    let preSpawns = 0;
    await withExecMock(
      ({ callback }) => { preSpawns++; callback(new Error('should not spawn'), '', ''); },
      async () => {
        await assert.rejects(
          renderPreview({ documentId: '/doc', variantId: '1', outputPath: `${outDir}/../x.jpg` }),
          /\.\./,
        );
        await assert.rejects(
          renderPreview({ documentId: '/doc', variantId: '1', outputPath: join(outDir, 'a\0.jpg') }),
          /output_path must be/,
        );
      },
    );
    assert.equal(preSpawns, 0);

    // 2. Capture folder refused across NFC/NFD + case differences; mkdtemp cleaned up on pre-submit refusal!
    let createdTmpDir = null;
    await withExecMock(
      ({ source, callback }) => {
        const v = { id: () => '1', parentImage: () => ({ path: () => join(sourceDir, 'IMG_1.CR3') }) };
        const doc = {
          id: () => '/doc',
          // Return uppercase NFC version of captureDir to test APFS-safe NFC + case-insensitive check.
          captures: () => join(root, 'CAF\u00c9 CAPTURE'),
          recipes: () => [],
          currentRecipe: () => null,
          jobs: () => [],
          variants: Object.assign(() => [v], { id: () => ['1'] }, [v]),
        };
        const m = source.match(/"folder":\s*"([^"]+)"/);
        if (m) createdTmpDir = m[1];
        try {
          callback(null, runJxaInVm(source, { currentDocument: () => doc }), '');
        } catch (err) {
          callback(Object.assign(new Error('failed'), { code: 1 }), '', `execution error: Error: ${err.message} (-2700)`);
        }
      },
      async () => {
        await assert.rejects(
          renderPreview({ documentId: '/doc', variantId: '1', outputPath: join(captureDir, 'out.jpg') }),
          /Capture folder/i,
        );
        assert.equal(createdTmpDir, null, 'Capture folder refusal happens before mkdtemp creates any temp dir');
      },
    );

    // 2b. A post-mkdtemp pre-submit refusal (e.g. bad recipe read-back) removes its temp dir!
    let refusedTmpDir = null;
    await withExecMock(
      ({ source, callback }) => {
        const v = { id: () => '1', parentImage: () => ({ path: () => join(sourceDir, 'IMG_1.CR3') }) };
        let made = null;
        const doc = {
          id: () => '/doc',
          captures: () => captureDir,
          recipes: () => (made ? [made] : []),
          currentRecipe: () => null,
          jobs: () => [],
          variants: Object.assign(() => [v], { id: () => ['1'] }, [v]),
        };
        const co = {
          currentDocument: () => doc,
          make: ({ withProperties }) => {
            const props = { ...withProperties };
            made = new Proxy({}, {
              get: (_t, k) => () => (k === 'existingFiles' ? 'overwrite' : props[k]),
              set: (_t, k, val) => { props[k] = val; return true; },
            });
            return made;
          },
          delete: () => { made = null; },
        };
        const m = source.match(/"folder":\s*"([^"]+)"/);
        if (m) refusedTmpDir = m[1];
        try {
          callback(null, runJxaInVm(source, co), '');
        } catch (err) {
          callback(Object.assign(new Error('failed'), { code: 1 }), '', `execution error: Error: ${err.message} (-2700)`);
        }
      },
      async () => {
        await assert.rejects(
          renderPreview({ documentId: '/doc', variantId: '1' }),
          /no processing submitted/i,
        );
        assert.ok(refusedTmpDir, 'expected mkdtemp dir to be created before recipe setup');
        assert.equal(existsSync(refusedTmpDir), false, 'mkdtemp dir must be removed on pre-submit refusal');
      },
    );

    // 3. Catalog (captures() throws): source image's folder is still protected!
    let catalogTmpDir = null;
    await withExecMock(
      ({ source, callback }) => {
        const v = { id: () => '1', parentImage: () => ({ path: () => join(sourceDir, 'IMG_1.CR3') }) };
        const doc = {
          id: () => '/doc',
          captures: () => { throw new Error('catalog has no captures folder'); },
          recipes: () => [],
          currentRecipe: () => null,
          jobs: () => [],
          variants: Object.assign(() => [v], { id: () => ['1'] }, [v]),
        };
        const m = source.match(/"folder":\s*"([^"]+)"/);
        if (m) catalogTmpDir = m[1];
        try {
          callback(null, runJxaInVm(source, { currentDocument: () => doc }), '');
        } catch (err) {
          callback(Object.assign(new Error('failed'), { code: 1 }), '', `execution error: Error: ${err.message} (-2700)`);
        }
      },
      async () => {
        await assert.rejects(
          renderPreview({ documentId: '/doc', variantId: '1', outputPath: join(sourceDir, 'preview.jpg') }),
          /source image's folder/i,
        );
        assert.ok(catalogTmpDir, 'expected temp dir to be created before target-variant lookup');
        assert.equal(existsSync(catalogTmpDir), false, 'mkdtemp dir must be removed on catalog source-folder refusal');
      },
    );

    // 4. Full render with: double-dot filename ("shot..final.jpg"), existing file + overwrite: true,
    //    returnImage: false, and Capture One 16.8.6 unchecking another enabled recipe on co.make().
    const destPath = join(outDir, 'shot..final.jpg');
    await writeFile(destPath, 'old-preview-bytes');
    let userRecipeEnabled = true;
    let madeRecipe = null;
    await withExecMock(
      async ({ source, callback }) => {
        const userRecipe = new Proxy(
          { name: () => 'Client JPEG', enabled: () => userRecipeEnabled },
          {
            set: (_t, k, val) => {
              if (k === 'enabled') userRecipeEnabled = Boolean(val);
              return true;
            },
          },
        );
        const v = { id: () => '1', parentImage: () => ({ path: () => join(sourceDir, 'IMG_1.CR3') }) };
        const doc = {
          id: () => '/doc',
          captures: () => captureDir,
          recipes: () => (madeRecipe ? [userRecipe, madeRecipe] : [userRecipe]),
          currentRecipe: () => userRecipe,
          jobs: () => [],
          variants: Object.assign(() => [v], { id: () => ['1'] }, [v]),
        };
        const co = {
          currentDocument: () => doc,
          make: ({ withProperties }) => {
            // Simulate Capture One 16.8.6 quirk: creating a recipe unchecks existing enabled recipes.
            userRecipeEnabled = false;
            const props = { ...withProperties };
            madeRecipe = new Proxy({}, {
              get: (_t, k) => () => props[k],
              set: (_t, k, val) => { props[k] = val; return true; },
            });
            return madeRecipe;
          },
          process: () => 'batch-prev',
          delete: () => { madeRecipe = null; },
        };
        try {
          const out = runJxaInVm(source, co);
          if (source.includes('co.process')) {
            const m = source.match(/"folder":\s*"([^"]+)"/);
            if (m) await writeFile(join(m[1], 'preview.jpg'), jpeg);
          }
          callback(null, out, '');
        } catch (err) {
          callback(Object.assign(new Error('failed'), { code: 1 }), '', `execution error: Error: ${err.message} (-2700)`);
        }
      },
      async () => {
        const res = await renderPreview({
          documentId: '/doc/',
          variantId: '1',
          outputPath: destPath,
          overwrite: true,
          returnImage: false,
        });
        assert.equal(res.data, '', 'returnImage=false must skip base64 encoding');
        assert.equal(res.width, 200);
        assert.equal(res.height, 100);
        assert.equal(res.savedTo, destPath);
        assert.equal(userRecipeEnabled, true, 'existing recipe enabled flag must be restored after co.make');
        assert.deepEqual(await readFile(destPath), jpeg);
      },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------ Comparison, Output, Layers, Variants

test('compareVariantSnapshots normalizes NFD/NFC paths and throws CaptureOneError WRONG_DOCUMENT on mismatch', async () => {
  const { compareVariantSnapshots } = await import('../dist/co/comparison.js');
  const { CaptureOneError } = await import('../dist/jxa/bridge.js');

  const ok = compareVariantSnapshots(
    {
      id: '1',
      document: { id: '/Users/me/Caf\u00e9/Session/', name: 'Caf\u00e9' },
      image: { path: '/Users/me/Caf\u00e9/IMG_1.CR3' },
      flags: { rating: 0 },
      adjustments: { exposure: 0 },
    },
    {
      id: '2',
      document: { id: '/Users/me/Cafe\u0301/Session', name: 'Cafe\u0301' },
      image: { path: '/Users/me/Cafe\u0301/IMG_1.CR3' },
      flags: { rating: 3 },
      adjustments: { exposure: 0.5 },
    },
  );
  assert.ok(ok.changes.some((d) => d.path === 'flags.rating'));
  assert.ok(ok.changes.some((d) => d.path === 'adjustments.exposure'));

  assert.throws(
    () =>
      compareVariantSnapshots(
        { id: '1', document: { id: '/docA', name: 'A' }, image: { path: '/a.cr3' } },
        { id: '2', document: { id: '/docB', name: 'B' }, image: { path: '/a.cr3' } },
      ),
    (err) => err instanceof CaptureOneError && err.code === 'WRONG_DOCUMENT',
  );
});

test('getRecipe avoids stringifying undefined and matches NFD/NFC names', async () => {
  const { getRecipe } = await import('../dist/co/output.js');
  await withExecMock(
    ({ source, callback }) => {
      const recipe = new Proxy(
        {
          name: () => 'Cafe\u0301 Print',
          enabled: () => true,
          outputFormat: () => 'JPEG',
          colorProfile: () => undefined,
        },
        {
          get: (target, k) => (k in target ? target[k] : () => undefined),
        },
      );
      const doc = { id: () => '/doc', recipes: () => [recipe] };
      callback(null, runJxaInVm(source, { currentDocument: () => doc }), '');
    },
    async () => {
      const res = await getRecipe('Caf\u00e9 Print');
      assert.equal(res.name, 'Cafe\u0301 Print');
      assert.equal(res.format.colorProfile, null);
      assert.notEqual(res.format.colorProfile, 'undefined');
    },
  );
});

test('setLumaRange writes all fields before read-back with float32 tolerance and createPeopleMask stops on fatal errors', async () => {
  const { setLumaRange, createPeopleMask } = await import('../dist/co/layers.js');

  // setLumaRange: writing rangeHigh clamps rangeLow -> write-all-then-read-all detects the clamp!
  await withExecMock(
    ({ source, callback }) => {
      const state = { rangeLow: 0, rangeHigh: 255, radius: 10 };
      const lr = new Proxy({}, {
        get: (_t, k) => () => state[k],
        set: (_t, k, val) => {
          state[k] = val;
          if (k === 'rangeHigh' && state.rangeLow > val) state.rangeLow = val;
          if (k === 'radius') state.radius = val + 0.000001; // float32 residual
          return true;
        },
      });
      const layer = { name: () => 'L1', kind: () => 'adjustment', lumaRange: () => lr };
      const v = { id: () => '1', name: () => 'shot', parentImage: () => ({ extension: () => 'cr3' }), layers: () => [layer] };
      const doc = { id: () => '/doc', variants: Object.assign(() => [v], { id: () => ['1'] }, [v]) };
      callback(null, runJxaInVm(source, { currentDocument: () => doc }), '');
    },
    async () => {
      const res = await setLumaRange({ variantId: '1', layerIndex: 0 }, { range_low: 150, range_high: 100, radius: 5 });
      assert.equal(res.applied.range_low.matched, false, 'cross-field clamping by later range_high write must be detected');
      assert.equal(res.applied.range_low.actual, 100);
      assert.equal(res.applied.range_high.matched, true);
      assert.equal(res.applied.radius.matched, true, 'float32 residual within tolerance must match');
    },
  );

  // createPeopleMask: fatal AppleEvent timeout on variant 1 must stop the batch instead of continuing to variant 2.
  let attempts = 0;
  await withExecMock(
    ({ source, callback }) => {
      const mkVar = (id) => ({
        id: () => id,
        name: () => 'img' + id,
        parentImage: () => ({ extension: () => 'cr3' }),
        layers: () => [{ name: () => 'Background', kind: () => 'background', enabled: () => true }],
      });
      const list = [mkVar('1'), mkVar('2')];
      const doc = { id: () => '/doc', variants: Object.assign(() => list, { id: () => ['1', '2'] }, list) };
      const co = {
        currentDocument: () => doc,
        createPeopleMask: () => {
          attempts++;
          throw new Error('AppleEvent timed out. (-1712)');
        },
      };
      callback(null, runJxaInVm(source, co), '');
    },
    async () => {
      const res = await createPeopleMask({ variantIds: ['1', '2'] }, null, null);
      assert.equal(attempts, 1, 'must not continue batch after AppleEvent timeout');
      assert.equal(res.status, 'incomplete');
      assert.deepEqual(res.unattemptedIds, ['2']);
    },
  );
});

test('listVariants normalizes captureDate safely and matches NFD/NFC collection names and nameContains', async () => {
  const { listVariants } = await import('../dist/co/variants.js');
  await withExecMock(
    ({ source, callback }) => {
      const makeImg = (d) => ({
        extension: () => 'cr3',
        path: () => '/photos/Cafe\u0301_001.cr3',
        fileSize: () => 1234,
        dimensions: () => ({ x: 4000, y: 3000 }),
        exifCaptureDate: () => d,
        exifCameraMake: () => 'Canon',
        exifCameraModel: () => 'R5',
        exifISO: () => '100',
        exifShutterSpeed: () => '1/250',
        exifAperture: () => '2.8',
        exifFocalLength: () => '50',
      });
      const v1 = {
        id: () => 'v1',
        name: () => 'Cafe\u0301_001',
        rating: () => 4,
        colorTag: () => 2,
        pick: () => true,
        selected: () => false,
        parentImage: () => makeImg(new Date('2026-01-15T12:30:00.000Z')),
      };
      const v2 = {
        id: () => 'v2',
        name: () => 'Cafe\u0301_002',
        rating: () => 4,
        colorTag: () => 2,
        pick: () => true,
        selected: () => false,
        parentImage: () => makeImg(new Date(NaN)),
      };
      const list = [v1, v2];
      const variants = Object.assign(() => list, {
        id: () => ['v1', 'v2'],
        rating: () => [4, 4],
        colorTag: () => [2, 2],
        pick: () => [true, true],
        selected: () => [false, false],
        parentImage: {
          extension: () => ['cr3', 'cr3'],
          path: () => ['/photos/Cafe\u0301_001.cr3', '/photos/Cafe\u0301_002.cr3'],
          fileSize: () => [1234, 1234],
          dimensions: () => [{ x: 4000, y: 3000 }, { x: 4000, y: 3000 }],
          exifCaptureDate: () => [new Date('2026-01-15T12:30:00.000Z'), new Date(NaN)],
          exifCameraMake: () => ['Canon', 'Canon'],
          exifCameraModel: () => ['R5', 'R5'],
          exifISO: () => ['100', '100'],
          exifShutterSpeed: () => ['1/250', '1/250'],
          exifAperture: () => ['2.8', '2.8'],
          exifFocalLength: () => ['50', '50'],
        },
      }, list);
      Object.defineProperty(variants, 'name', { value: () => ['Cafe\u0301_001', 'Cafe\u0301_002'] });
      const col = {
        id: () => 'col-1',
        name: () => 'Cafe\u0301 Selects',
        variants,
      };
      const doc = {
        id: () => '/doc',
        currentCollection: () => col,
        collections: () => [col],
        variants,
      };
      callback(null, runJxaInVm(source, { currentDocument: () => doc }), '');
    },
    async () => {
      const res = await listVariants({
        scope: 'collection',
        collection: 'Caf\u00e9 Selects',
        filter: { nameContains: 'Caf\u00e9' },
        fields: ['exif'],
        limit: 50,
        offset: 0,
      });
      assert.equal(res.matched, 2);
      assert.equal(res.variants[0].image.captureDate, '2026-01-15T12:30:00.000Z');
      assert.equal(res.variants[1].image.captureDate, null);
    },
  );
});
