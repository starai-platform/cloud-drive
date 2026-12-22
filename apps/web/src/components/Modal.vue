<script setup lang="ts">
import { ref, useId, watch } from 'vue';
import Icon from './Icon.vue';
defineOptions({ name: 'AppModal' });
const props = defineProps<{ open: boolean; title: string }>();
const emit = defineEmits<{ close: [] }>();
const titleId = useId();
const element = ref<HTMLDialogElement>();
function close(): void { emit('close'); }
function cancel(event: Event): void { event.preventDefault(); close(); }
watch(() => props.open, open => { if (open) element.value?.showModal(); else element.value?.close(); }, { flush: 'post' });
</script>
<template><dialog ref="element" class="modal" :aria-labelledby="titleId" @cancel="cancel"><div class="modal-header"><h2 :id="titleId">{{ title }}</h2><button class="icon-button" aria-label="关闭弹窗" @click="close"><Icon name="close" /></button></div><slot /></dialog></template>
