<script setup lang="ts">
defineOptions({ name: 'TaskFeedback' });
defineProps<{ error?: string; requestId?: string; notice?: string }>();
</script>
<template><div v-if="error" class="feedback error" role="alert">{{ error }}<small v-if="requestId">请求编号 {{ requestId }}</small></div><div v-else-if="notice" class="feedback success" role="status">{{ notice }}</div></template>
