<template>
  <svg
    xmlns="http://www.w3.org/2000/svg"
    viewBox="0 0 64 64"
    fill="none"
    aria-hidden="true"
  >
    <!-- Outer dashed selection marquee synced to theme accent blue -->
    <g
      stroke="var(--color-blue-400)"
      stroke-width="3"
      stroke-linecap="round"
    >
      <line x1="19.5" y1="10" x2="24.7" y2="10" />
      <line x1="29.4" y1="10" x2="34.6" y2="10" />
      <line x1="39.3" y1="10" x2="44.5" y2="10" />

      <line x1="19.5" y1="54" x2="24.7" y2="54" />
      <line x1="29.4" y1="54" x2="34.6" y2="54" />
      <line x1="39.3" y1="54" x2="44.5" y2="54" />

      <line x1="10" y1="19.5" x2="10" y2="24.7" />
      <line x1="10" y1="29.4" x2="10" y2="34.6" />
      <line x1="10" y1="39.3" x2="10" y2="44.5" />

      <line x1="54" y1="19.5" x2="54" y2="24.7" />
      <line x1="54" y1="29.4" x2="54" y2="34.6" />
      <line x1="54" y1="39.3" x2="54" y2="44.5" />
    </g>

    <!-- 4 corner handles tinted directly from theme blue + panel surface -->
    <g
      style="fill: color-mix(in srgb, var(--color-blue-400) 22%, var(--color-slate-900))"
      stroke="var(--color-blue-400)"
      stroke-width="2.7"
    >
      <circle cx="10" cy="10" r="4.9" />
      <circle cx="54" cy="10" r="4.9" />
      <circle cx="10" cy="54" r="4.9" />
      <circle cx="54" cy="54" r="4.9" />
    </g>

    <!-- Minimalist monoline sketch (no red/green fills; adapts cleanly to dark & light neutral ink) -->
    <g
      stroke="var(--color-slate-200)"
      stroke-width="2.6"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path
        d="M 33.2 24.0 C 33.2 19.6, 37.0 17.0, 41.5 18.0 C 40.7 22.1, 37.2 24.3, 33.2 24.0 Z"
      />
      <path
        d="M 32 27.6 C 29.5 24.5, 23.4 24.7, 21.3 29.8 C 19.6 33.8, 20.3 39.9, 23.0 43.7 C 25.0 46.5, 29.2 46.7, 32 44.4 C 34.8 46.7, 39.0 46.5, 41.0 43.7 C 43.7 39.9, 44.4 33.8, 42.7 29.8 C 40.6 24.7, 34.5 24.5, 32 27.6 Z"
      />
    </g>
  </svg>
</template>
