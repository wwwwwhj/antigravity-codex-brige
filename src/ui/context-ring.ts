export function renderContextRing(rate: number, size: number, tone: string): string {
  return `<svg class="context-ring ${tone}" width="${size}" height="${size}" viewBox="0 0 20 20"
    aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2">
    <circle cx="10" cy="10" r="8" opacity=".18"/>
    ${rate > 0 ? `<circle cx="10" cy="10" r="8" pathLength="100" stroke-dasharray="${Math.min(1, rate) * 100} 100"
      stroke-linecap="round" transform="rotate(-90 10 10)"/>` : ''}
  </svg>`;
}
