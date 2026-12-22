import type {ComponentOpticalData} from './model.ts';
// Source-bound original vendor data. The same record format is used by the saved
// library for every imported prescription; no material name implies a default law.
export const bundledComponentData: {sourceHash: string; data: ComponentOpticalData}[] = [
  {
    sourceHash: '7cc8c97bf1a099ff3f2197fc1dd236cda9d53ebeb439daa329dd0f16d1429506',
    data: {
      glasses: [],
      dependencies: [
        {
          name: 'GRIN2308A-original-gradient9.dat',
          kind: 'gradient9',
          encoding: 'utf-8',
          // Original archive GRADIENT_9.DAT SHA256: 618dc4f6b3251545df0bd60f4b6d0d66b79b6b613c311061794941e1c76601af.
          text: 'SLW-1.8\r\n1.5868\r\n8.14e-3\r\n.3238\r\n5.364e-3\r\n2.626e-4\r\n',
        },
      ],
    },
  },
];
