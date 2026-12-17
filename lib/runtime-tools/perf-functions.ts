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

import {CompilationResult} from '../../types/compilation/compilation.interfaces.js';
import {PerfFunctionRow, PerfFunctionsBlock} from '../../types/execution/perf-functions.interfaces.js';
import {ArtifactType} from '../../types/tool.interfaces.js';
import * as exec from '../exec.js';
import {logger} from '../logger.js';
import {PerfDataFilename, PerfSettings} from './perf.js';

const MAX_REPORT_OUTPUT = 2 * 1024 * 1024;

// Rows with less than this share of the samples are left out, and so are all but the biggest rows.
export const MIN_FUNCTION_SHARE = 0.005;
export const MAX_FUNCTION_ROWS = 50;

// perf pads its columns even when asked to separate them, and a C++ name can hold any other separator.
const SEPARATOR = '\t';

// `# Samples: 10K of event 'cycles:u'`
const EVENT = /^# Samples:.* of event '(.+)'/m;
// The privilege level perf prints before a symbol, e.g. `[.]` for user space.
const LEVEL = /^\[.\]\s+/;

type ReportRow = {samples: number; dso: string; symbol: string};

function reportRows(text: string, columns: number): ReportRow[] | undefined {
    const rows: ReportRow[] = [];
    for (const line of text.split(/\r?\n/)) {
        if (line.startsWith('#') || line.trim() === '') continue;
        const fields = line.split(SEPARATOR);
        const samples = Number(fields[0]);
        if (fields.length !== columns || !Number.isInteger(samples) || samples < 0) return undefined;
        rows.push({samples, dso: fields[1].trim(), symbol: (fields[2] ?? '').trim().replace(LEVEL, '')});
    }
    return rows;
}

/**
 * Where the samples were taken, from two of perf's reports: the samples in each object, and the samples in each
 * function perf can name. What is left of an object is code with no name, which gets one row for the whole object:
 * a library without its symbol table (as distributions ship libc) would otherwise have a row for each address.
 * Returns undefined for a recording with no samples, or for output that isn't perf's.
 */
export function parsePerfReports(byObject: string, byFunction: string, ownDso: string): PerfFunctionsBlock | undefined {
    const objects = reportRows(byObject, 2);
    const named = reportRows(byFunction, 3);
    const event = EVENT.exec(byObject)?.[1];
    if (!objects || !named || !event) return undefined;
    const samples = objects.reduce((sum, row) => sum + row.samples, 0);
    if (samples === 0) return undefined;

    const unnamed = new Map(objects.map(row => [row.dso, row.samples]));
    const functions: PerfFunctionRow[] = [];
    for (const row of named) {
        const left = unnamed.get(row.dso);
        // The two reports are of one recording, so a function can't have samples its object doesn't.
        if (left === undefined || left < row.samples) return undefined;
        unnamed.set(row.dso, left - row.samples);
        functions.push({dso: row.dso, name: row.symbol, samples: row.samples, own: row.dso === ownDso});
    }
    for (const [dso, left] of unnamed) {
        if (left > 0) functions.push({dso, name: '', samples: left, own: dso === ownDso});
    }
    functions.sort((a, b) => b.samples - a.samples || a.dso.localeCompare(b.dso) || a.name.localeCompare(b.name));
    return {
        event,
        samples,
        functions: functions.filter(row => row.samples >= samples * MIN_FUNCTION_SHARE).slice(0, MAX_FUNCTION_ROWS),
    };
}

/**
 * Adds where the run's samples were taken, by function, in the program's own binary and in the libraries it called:
 * the annotation shows only the program's own code, and a benchmark can spend most of its time outside it.
 */
export async function addPerfFunctions(
    result: CompilationResult,
    executable: string,
    homeDir: string,
    perf: PerfSettings,
    timeoutMs: number,
): Promise<void> {
    const report = (sort: string, fields: string, ...more: string[]) =>
        exec.execute(
            perf.annotatePath,
            [
                'report',
                '-i',
                path.join(homeDir, PerfDataFilename),
                '--stdio',
                '--sort',
                sort,
                '-F',
                fields,
                '-t',
                SEPARATOR,
                ...more,
            ],
            {
                customCwd: homeDir,
                appHome: homeDir,
                timeoutMs,
                maxOutput: MAX_REPORT_OUTPUT,
                // As for the annotation: the program could have left a .perfconfig in its home directory.
                env: {PERF_CONFIG_NOGLOBAL: '1', PERF_CONFIG_NOSYSTEM: '1'},
            },
        );
    let block: PerfFunctionsBlock | undefined;
    try {
        const [byObject, byFunction] = await Promise.all([
            report('dso', 'sample,dso'),
            report('dso,sym', 'sample,dso,sym', '--hide-unresolved'),
        ]);
        const failed = [byObject, byFunction].find(r => r.code !== 0 || r.truncated);
        if (failed) {
            logger.warn(`perf report failed with code ${failed.code}: ${failed.stderr.trim()}`);
            // A rerun might well report, so don't let the cache keep this result without the table.
            result.okToCache = false;
            return;
        }
        block = parsePerfReports(byObject.stdout, byFunction.stdout, path.basename(executable));
    } catch (e) {
        // The benchmark's own results are still good, so they go back without the table.
        logger.error('Could not run perf report:', e);
        result.okToCache = false;
        return;
    }
    // No samples, e.g. because the program stopped before it got going.
    if (!block) return;
    if (!result.artifacts) result.artifacts = [];
    result.artifacts.push({
        content: Buffer.from(JSON.stringify(block)).toString('base64'),
        type: ArtifactType.perffunctions,
        name: 'perf-functions.json',
        title: 'perf functions',
    });
}
