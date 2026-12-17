// Copyright (c) 2026, Compiler Explorer Authors
// All rights reserved.
//
// Redistribution and use in source and binary forms, with or without
// modification, are permitted provided that the following conditions are met:
//
//     * Redistributions of source code must retain the above copyright notice,
//       this list of conditions and the following disclaimer.
//     * Redistributions in binary form must reproduce the above copyright
//       notice, this list of conditions and the following disclaimer in the
//       documentation and/or other materials provided with the distribution.
//
// THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
// AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
// IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE
// ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT OWNER OR CONTRIBUTORS BE
// LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR
// CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF
// SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS
// INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN
// CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE)
// ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE
// POSSIBILITY OF SUCH DAMAGE.

import path from 'node:path';

import {afterEach, describe, expect, it, vi} from 'vitest';

import * as exec from '../../lib/exec.js';
import {PerfSettings} from '../../lib/runtime-tools/perf.js';
import {
    addPerfFunctions,
    MAX_FUNCTION_ROWS,
    MIN_FUNCTION_SHARE,
    parsePerfReports,
} from '../../lib/runtime-tools/perf-functions.js';
import {CompilationResult} from '../../types/compilation/compilation.interfaces.js';
import {UnprocessedExecResult} from '../../types/execution/execution.interfaces.js';
import {PerfFunctionsBlock} from '../../types/execution/perf-functions.interfaces.js';
import {ArtifactType} from '../../types/tool.interfaces.js';

const settings: PerfSettings = {
    recordPath: '/var/lib/ce-perf/perf',
    annotatePath: '/usr/bin/perf',
    annotateTimeoutMs: 2000,
    counters: [],
    countersPeriodNs: 1000000,
    countersTimeoutMs: 2000,
    tracefsPath: '',
    sampledEvent: 'cycles',
    sampledEvents: ['cycles'],
};

const ran: UnprocessedExecResult = {
    code: 0,
    okToCache: true,
    timedOut: false,
    filenameTransform: x => x,
    stdout: '',
    stderr: '',
    truncated: false,
    execTime: 1,
};

// As perf 7.0 prints `report --stdio --sort dso -F sample,dso -t <tab>`: padded columns, and comments around them.
function byObject(rows: [number, string][], event = 'cycles:u'): string {
    return [
        '# To display the perf.data header info, please use --header/--header-only options.',
        '#',
        '# Total Lost Samples: 0',
        '#',
        `# Samples: 10K of event '${event}'`,
        '# Event count (approx.): 9507602040',
        '#',
        '#      Samples\tShared Object       ',
        '#',
        ...rows.map(([samples, dso]) => ` ${String(samples).padEnd(11)}\t${dso.padEnd(20)}`),
        '',
        '',
    ].join('\n');
}

// And `report --stdio --sort dso,sym -F sample,dso,sym -t <tab> --hide-unresolved`.
function byFunction(rows: [number, string, string][]): string {
    return [
        "# Samples: 3K of event 'cycles:u'",
        '#',
        '#      Samples\tShared Object       \tSymbol   ',
        '#',
        ...rows.map(([samples, dso, symbol]) => ` ${String(samples).padEnd(11)}\t${dso.padEnd(20)}\t[.] ${symbol}`),
        '',
    ].join('\n');
}

const SORT_LOOP =
    'void std::__introsort_loop<__gnu_cxx::__normal_iterator<unsigned int*, std::vector<unsigned int, ' +
    'std::allocator<unsigned int> > >, long, __gnu_cxx::__ops::_Iter_less_iter>(long) [clone .isra.0]';

// A run that spends most of its time in libc's memcpy and libm's sin, neither of which has a name in the recording.
const OBJECTS = byObject([
    [3069, 'bench'],
    [11, 'ld-linux-x86-64.so.2'],
    [4621, 'libc.so.6'],
    [2399, 'libm.so.6'],
    [438, 'libstdc++.so.6.0.35'],
    [11, '[unknown]'],
]);
const FUNCTIONS = byFunction([
    [1642, 'bench', SORT_LOOP],
    [616, 'bench', 'BM_Sort(benchmark::State&)'],
    [452, 'bench', 'BM_Map(benchmark::State&)'],
    [30, 'bench', 'main'],
    [189, 'libc.so.6', 'cfree'],
    [158, 'libc.so.6', 'malloc'],
    [171, 'libstdc++.so.6.0.35', 'std::_Rb_tree_insert_and_rebalance(bool, std::_Rb_tree_node_base*)'],
]);

describe('where perf took its samples, by function', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("gives a library's unnamed code one row, and counts every sample", () => {
        const block = parsePerfReports(OBJECTS, FUNCTIONS, 'bench')!;
        expect(block.event).toEqual('cycles:u');
        expect(block.samples).toEqual(3069 + 11 + 4621 + 2399 + 438 + 11);
        expect(block.functions.slice(0, 4)).toEqual([
            {dso: 'libc.so.6', name: '', samples: 4621 - 189 - 158, own: false},
            {dso: 'libm.so.6', name: '', samples: 2399, own: false},
            {dso: 'bench', name: SORT_LOOP, samples: 1642, own: true},
            {dso: 'bench', name: 'BM_Sort(benchmark::State&)', samples: 616, own: true},
        ]);
        // The program's own unnamed code is a row like any other.
        expect(block.functions).toContainEqual({
            dso: 'bench',
            name: '',
            samples: 3069 - 1642 - 616 - 452 - 30,
            own: true,
        });
    });

    it('leaves out rows with too few samples to matter, biggest first', () => {
        const block = parsePerfReports(OBJECTS, FUNCTIONS, 'bench')!;
        const least = block.samples * MIN_FUNCTION_SHARE;
        expect(block.functions.every(row => row.samples >= least)).toBe(true);
        expect(block.functions.map(row => row.name)).not.toContain('main');
        expect(block.functions.map(row => row.dso)).not.toContain('[unknown]');
        const counts = block.functions.map(row => row.samples);
        expect(counts).toEqual([...counts].sort((a, b) => b - a));
    });

    it('lists no more rows than the pane can show', () => {
        const many = Array.from({length: 150}, (_, i): [number, string, string] => [100, 'bench', `f${i}()`]);
        const block = parsePerfReports(byObject([[15000, 'bench']]), byFunction(many), 'bench')!;
        expect(block.functions).toHaveLength(MAX_FUNCTION_ROWS);
        expect(block.samples).toEqual(15000);
    });

    it('names the event perf sampled, which may not be the one it was asked for', () => {
        const block = parsePerfReports(byObject([[394, 'bench']], 'task-clock:u'), byFunction([]), 'bench')!;
        expect(block.event).toEqual('task-clock:u');
        expect(block.functions).toEqual([{dso: 'bench', name: '', samples: 394, own: true}]);
    });

    it('has nothing to say about a recording with no samples, or output that is not a report', () => {
        expect(parsePerfReports(byObject([]), byFunction([]), 'bench')).toBeUndefined();
        expect(parsePerfReports('', '', 'bench')).toBeUndefined();
        expect(parsePerfReports('perf: command not found\n', '', 'bench')).toBeUndefined();
        // A function with more samples than its object has is not from the same recording.
        const mismatched = byFunction([[500, 'bench', 'f()']]);
        expect(parsePerfReports(byObject([[100, 'bench']]), mismatched, 'bench')).toBeUndefined();
        expect(
            parsePerfReports(byObject([[100, 'bench']]), byFunction([[5, 'other.so', 'f()']]), 'bench'),
        ).toBeUndefined();
    });

    it('asks perf for both reports, jailed in the home directory like the annotation', async () => {
        const execute = vi.spyOn(exec, 'execute').mockImplementation(async (_command, args) => ({
            ...ran,
            stdout: args.includes('dso,sym') ? FUNCTIONS : OBJECTS,
        }));
        const result = {okToCache: true} as CompilationResult;
        await addPerfFunctions(result, '/tmp/home/bench', '/tmp/home', settings, 1500);

        expect(execute).toHaveBeenCalledTimes(2);
        for (const [command, args, options] of execute.mock.calls) {
            expect(command).toEqual('/usr/bin/perf');
            expect(args).toEqual(expect.arrayContaining(['report', path.join('/tmp/home', 'perf.data'), '--stdio']));
            expect(options).toMatchObject({customCwd: '/tmp/home', appHome: '/tmp/home', timeoutMs: 1500});
            // The program could have written a .perfconfig into perf's HOME.
            expect(options?.env).toMatchObject({PERF_CONFIG_NOGLOBAL: '1', PERF_CONFIG_NOSYSTEM: '1'});
        }
        // Only the report of named functions leaves the unnamed code out, or the totals would lose it.
        expect(execute.mock.calls.map(([, args]) => args.includes('--hide-unresolved'))).toEqual([false, true]);
        expect(result.artifacts?.map(a => a.type)).toEqual([ArtifactType.perffunctions]);
        const block: PerfFunctionsBlock = JSON.parse(Buffer.from(result.artifacts![0].content, 'base64').toString());
        expect(block.functions[0]).toEqual({dso: 'libc.so.6', name: '', samples: 4274, own: false});
        expect(result.okToCache).toBe(true);
    });

    it('adds nothing, and still caches, when the recording has no samples', async () => {
        vi.spyOn(exec, 'execute').mockResolvedValue({...ran, stdout: byObject([])});
        const result = {okToCache: true} as CompilationResult;
        await addPerfFunctions(result, '/tmp/home/bench', '/tmp/home', settings, 2000);
        expect(result.artifacts).toBeUndefined();
        expect(result.okToCache).toBe(true);
    });

    it("keeps the run's results, uncached, when a report fails, is cut short or can't start", async () => {
        const failures = [
            () => vi.spyOn(exec, 'execute').mockResolvedValue({...ran, code: 255, stderr: 'incompatible file format'}),
            () => vi.spyOn(exec, 'execute').mockResolvedValue({...ran, stdout: OBJECTS, truncated: true}),
            () => vi.spyOn(exec, 'execute').mockRejectedValue(new Error('spawn ENOENT')),
        ];
        for (const fail of failures) {
            fail();
            const result = {okToCache: true} as CompilationResult;
            await addPerfFunctions(result, '/tmp/home/bench', '/tmp/home', settings, 2000);
            expect(result.artifacts).toBeUndefined();
            expect(result.okToCache).toBe(false);
            vi.restoreAllMocks();
        }
    });
});
