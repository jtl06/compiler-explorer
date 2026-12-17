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

import {describe, expect, it} from 'vitest';

import {
    functionTableRows,
    OWN_LABEL,
    parsePerfFunctions,
    REST_LABEL,
    UNNAMED_LABEL,
    UNNAMED_TITLE,
} from '../../../shared/benchmark-perf-functions.js';
import type {PerfFunctionsBlock} from '../../../types/execution/perf-functions.interfaces.js';

const SORT_LOOP = 'void std::__introsort_loop<unsigned int*, long>(unsigned int*, unsigned int*, long) [clone .isra.0]';

// A run that spent most of its time in libc and libm, as the server reports it.
const BLOCK: PerfFunctionsBlock = {
    event: 'cycles:u',
    samples: 10549,
    functions: [
        {dso: 'libc.so.6', name: '', samples: 4274, own: false},
        {dso: 'libm.so.6', name: '', samples: 2399, own: false},
        {dso: 'output.s', name: SORT_LOOP, samples: 1642, own: true},
        {dso: 'output.s', name: 'BM_Sort(benchmark::State&)', samples: 616, own: true},
        {dso: 'output.s', name: 'BM_Map(benchmark::State&)', samples: 452, own: true},
        {dso: 'libc.so.6', name: 'cfree', samples: 189, own: false},
        {dso: 'output.s', name: 'tiny()', samples: 60, own: true},
    ],
};

// The annotation of the same run: the hotter of the program's own functions, in perf's order.
const ANNOTATED = [
    {name: SORT_LOOP, samples: 1642},
    {name: 'BM_Sort(benchmark::State&)', samples: 616},
    {name: 'BM_Map(benchmark::State&)', samples: 452},
];

describe('The table of where a benchmark run spent its samples', () => {
    it('reads the block the server sends, and nothing else', () => {
        expect(parsePerfFunctions(JSON.stringify(BLOCK))).toEqual(BLOCK);
        expect(parsePerfFunctions('')).toBeUndefined();
        expect(parsePerfFunctions('[]')).toBeUndefined();
        expect(parsePerfFunctions(JSON.stringify({...BLOCK, samples: 0}))).toBeUndefined();
        expect(parsePerfFunctions(JSON.stringify({...BLOCK, functions: []}))).toBeUndefined();
        // Rows that aren't rows are dropped.
        const odd = {...BLOCK, functions: [...BLOCK.functions, {dso: 'x', name: 3, samples: 5, own: true}, null]};
        expect(parsePerfFunctions(JSON.stringify(odd))).toEqual(BLOCK);
    });

    it('shows each row as a share of all the samples, with where the code is', () => {
        const rows = functionTableRows(BLOCK, ANNOTATED);
        expect(rows.slice(0, 3).map(row => [row.share, row.samples, row.where])).toEqual([
            ['40.5%', '4,274', 'libc.so.6'],
            ['22.7%', '2,399', 'libm.so.6'],
            ['15.6%', '1,642', OWN_LABEL],
        ]);
    });

    it("says what a library's row stands for when perf has no names for its code", () => {
        const [libc] = functionTableRows(BLOCK, ANNOTATED);
        expect(libc).toMatchObject({label: UNNAMED_LABEL, title: UNNAMED_TITLE});
        expect(libc.annotated).toBeUndefined();
    });

    it('keeps the whole of a long name for the tooltip', () => {
        expect(functionTableRows(BLOCK, ANNOTATED)[2]).toMatchObject({label: SORT_LOOP, title: SORT_LOOP});
    });

    it('links a function to its disassembly only when the annotation has that very function', () => {
        const rows = functionTableRows(BLOCK, ANNOTATED);
        expect(rows.map(row => row.annotated)).toEqual([
            undefined,
            undefined,
            0,
            1,
            2,
            undefined,
            undefined,
            undefined,
        ]);
        // Not in the annotation.
        expect(rows[6]).toMatchObject({label: 'tiny()', where: OWN_LABEL});
        // A library's function of the same name is not the program's.
        const lib = {
            ...BLOCK,
            functions: [{dso: 'libfoo.so', name: 'BM_Sort(benchmark::State&)', samples: 616, own: false}],
        };
        expect(functionTableRows(lib, ANNOTATED)[0].annotated).toBeUndefined();
        // Two functions can share a name (static ones in different files), and then the samples tell them apart.
        const twins = [
            {name: 'helper()', samples: 100},
            {name: 'helper()', samples: 300},
        ];
        const twin = {...BLOCK, functions: [{dso: 'output.s', name: 'helper()', samples: 300, own: true}]};
        expect(functionTableRows(twin, twins)[0].annotated).toEqual(1);
        expect(functionTableRows(BLOCK, [])[2].annotated).toBeUndefined();
    });

    it('ends with the samples that were in rows too small to list', () => {
        const rows = functionTableRows(BLOCK, ANNOTATED);
        const listed = BLOCK.functions.reduce((sum, row) => sum + row.samples, 0);
        expect(rows.at(-1)).toMatchObject({
            label: REST_LABEL,
            samples: (10549 - listed).toLocaleString('en-US'),
            share: `${((100 * (10549 - listed)) / 10549).toFixed(1)}%`,
            where: '',
        });
        const whole = {...BLOCK, samples: listed};
        expect(functionTableRows(whole, ANNOTATED).map(row => row.label)).not.toContain(REST_LABEL);
    });
});
