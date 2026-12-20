export const putGroups = [
  [
    { kind: 'obj', label: 'Object', key: '1', textType: 1 },
    { kind: 'msg', label: 'Message', key: '2', textType: 2 },
    { kind: 'floatatom', label: 'Number', key: '3' },
    { kind: 'listbox', label: 'List', key: '4' },
    { kind: 'symbolatom', label: 'Symbol' },
    { kind: 'text', label: 'Comment', key: '5', textType: 0 },
  ],
  [
    { kind: 'bng', label: 'Bang', key: 'B' },
    { kind: 'tgl', label: 'Toggle', key: 'T' },
    { kind: 'nbx', label: 'Number2', key: 'N' },
    { kind: 'vsl', label: 'Vslider', key: 'V' },
    { kind: 'hsl', label: 'Hslider', key: 'J' },
    { kind: 'vradio', label: 'Vradio', key: 'D' },
    { kind: 'hradio', label: 'Hradio', key: 'I' },
    { kind: 'vu', label: 'VU Meter', key: 'U' },
    { kind: 'cnv', label: 'Canvas', key: 'C' },
  ],
  [
    { kind: 'graph', label: 'Graph', key: 'G' },
    { kind: 'array', label: 'Array', key: 'A' },
  ],
];

export const putItems = new Map(putGroups.flat().map((item) => [item.kind, item]));
