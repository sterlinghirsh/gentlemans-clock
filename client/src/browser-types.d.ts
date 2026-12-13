interface Window {
  GC_BUILD?: string;
  GC_SERVER?: string;
  webkitAudioContext?: typeof AudioContext;
}

declare module 'qrcode/lib/core/qrcode.js' {
  export function create(text: string, options: {errorCorrectionLevel: 'L'}): {
    version: number;
    modules: {size: number; get(row: number, column: number): number};
  };
}
