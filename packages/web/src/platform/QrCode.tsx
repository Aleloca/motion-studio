import { encodeQr, qrPath } from './qr.ts';

/** An inline SVG QR code of `text`. */
export function QrCode({ text, label, size = 192 }: { text: string; label: string; size?: number }) {
  const { d, side } = qrPath(encodeQr(text));
  return (
    <svg role="img" aria-label={label} width={size} height={size} viewBox={`0 0 ${side} ${side}`} shapeRendering="crispEdges" className="ms-qr">
      <rect width={side} height={side} fill="#fff" />
      <path d={d} fill="#000" />
    </svg>
  );
}
