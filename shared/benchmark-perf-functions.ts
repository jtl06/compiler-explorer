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

import type {PerfFunctionRow, PerfFunctionsBlock} from '../types/execution/perf-functions.interfaces.js';

function isRow(row: any): row is PerfFunctionRow {
    return (
        typeof row === 'object' &&
        row !== null &&
        typeof row.dso === 'string' &&
        typeof row.name === 'string' &&
        Number.isInteger(row.samples) &&
        row.samples > 0 &&
        typeof row.own === 'boolean'
    );
}

/** The server's table of where a run's samples were taken (see PerfFunctionsBlock), or nothing if it isn't one. */
export function parsePerfFunctions(text: string): PerfFunctionsBlock | undefined {
    let block: any;
    try {
        block = JSON.parse(text);
    } catch {
        return undefined;
    }
    if (typeof block !== 'object' || block === null || typeof block.event !== 'string') return undefined;
    if (!Number.isInteger(block.samples) || block.samples <= 0 || !Array.isArray(block.functions)) return undefined;
    const functions: PerfFunctionRow[] = block.functions.filter(isRow);
    if (functions.length === 0) return undefined;
    return {event: block.event, samples: block.samples, functions};
}

export const UNNAMED_LABEL = '(code with no symbol names)';
export const UNNAMED_TITLE =
    'perf has no function names for this code, so all of it is counted together. Libraries often come without ' +
    'their symbol tables.';
export const OWN_LABEL = 'this program';
export const REST_LABEL = '(everything else)';
export const REST_TITLE = 'Functions with too few samples to list.';

export type FunctionTableRow = {
    share: string;
    samples: string;
    // The program itself, or the library the code is in.
    where: string;
    label: string;
    // The whole name, since the label can be cut short, or what a row that isn't one function stands for.
    title: string;
    // The index of this function in the annotation, if the annotation has its disassembly.
    annotated?: number;
};

function shareOf(samples: number, total: number): string {
    return `${((100 * samples) / total).toFixed(1)}%`;
}

/**
 * The rows of the table, biggest first, with a last row for the samples the server left out as too small to list. A
 * function is linked to its disassembly only when the annotation has one of the same name with the same samples: the
 * annotation covers only the hotter of the program's own functions.
 */
export function functionTableRows(
    block: PerfFunctionsBlock,
    annotated: {name: string; samples?: number}[],
): FunctionTableRow[] {
    const rows = block.functions.map((row): FunctionTableRow => {
        const index =
            row.own && row.name ? annotated.findIndex(fn => fn.name === row.name && fn.samples === row.samples) : -1;
        return {
            share: shareOf(row.samples, block.samples),
            samples: row.samples.toLocaleString('en-US'),
            where: row.own ? OWN_LABEL : row.dso,
            label: row.name || UNNAMED_LABEL,
            title: row.name || UNNAMED_TITLE,
            ...(index >= 0 && {annotated: index}),
        };
    });
    const rest = block.samples - block.functions.reduce((sum, row) => sum + row.samples, 0);
    if (rest > 0) {
        rows.push({
            share: shareOf(rest, block.samples),
            samples: rest.toLocaleString('en-US'),
            where: '',
            label: REST_LABEL,
            title: REST_TITLE,
        });
    }
    return rows;
}
