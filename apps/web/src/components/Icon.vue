<script setup lang="ts">
import { computed } from 'vue';
defineOptions({ name: 'AppIcon' });
const props = defineProps<{ name: string; size?: number }>();
const paths: Record<string, string> = {
  grid: 'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
  folder: 'M3 7V5a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z',
  file: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z M14 2v6h6 M8 13h8 M8 17h5',
  upload: 'M12 16V3 M7 8l5-5 5 5 M3 16v4a1 1 0 0 0 1 1h16a1 1 0 0 0 1-1v-4',
  download: 'M12 3v13 M7 11l5 5 5-5 M3 17v3a1 1 0 0 0 1 1h16a1 1 0 0 0 1-1v-3',
  package: 'M12 3 3 8v9l9 5 9-5V8z M3 8l9 5 9-5 M12 13v9 M7.5 5.5l9 5',
  transfer: 'M3 7h17 M15 2l5 5-5 5 M21 17H4 M9 12l-5 5 5 5',
  trash: 'M3 6h18 M9 6V3h6v3 M5 6l1 15h12l1-15 M10 10v7 M14 10v7',
  chart: 'M3 3v18h18 M7 16v-4 M12 16V7 M17 16v-6',
  shield: 'M12 2 3 6v6c0 5 9 10 9 10s9-5 9-10V6z M8 12l3 3 5-6',
  settings: 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8 M9 3h6l1 3 3 1 2 5-2 5-3 1-1 3H9l-1-3-3-1-2-5 2-5 3-1z',
  search: 'M21 21l-5-5 M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0',
  plus: 'M12 5v14 M5 12h14',
  chevron: 'M9 5l7 7-7 7',
  cloud: 'M6 18a5 5 0 0 1-1-10 7 7 0 0 1 13-1 5 5 0 0 1 0 11H6',
  logout: 'M9 3H4v18h5 M10 12h11 M16 7l5 5-5 5',
  refresh: 'M20 7a9 9 0 1 0 1 8 M20 2v5h-5',
  check: 'M4 12l5 5L20 6',
  close: 'M6 6l12 12 M18 6 6 18',
  info: 'M12 11v6 M12 7v.01 M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0',
  copy: 'M8 8h13v13H8z M16 8V3H3v13h5',
};
const path = computed(() => paths[props.name] ?? paths.file);
</script>
<template><svg :width="size ?? 20" :height="size ?? 20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path :d="path" /></svg></template>
