<script setup lang="ts">
import { ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useSession } from '../stores/session';
import { useTask } from '../composables/task';
import Feedback from '../components/Feedback.vue';
import Icon from '../components/Icon.vue';
defineOptions({ name: 'LoginPage' });
const session = useSession();
const router = useRouter();
const route = useRoute();
const { busy, error, requestId, run } = useTask();
const username = ref('');
const password = ref('');
async function login(): Promise<void> {
  await run(async () => { await session.login(username.value, password.value); password.value = ''; const next = typeof route.query.next === 'string' && route.query.next.startsWith('/') && !route.query.next.startsWith('//') ? route.query.next : '/'; await router.push(next); });
}
</script>
<template><div class="login-layout"><section class="login-story"><RouterLink to="/" class="brand"><span class="brand-mark"><Icon name="cloud" :size="27" /></span><span>Cloud Drive<small>团队文件空间</small></span></RouterLink><div class="login-copy"><p class="eyebrow">A SPACE FOR YOUR TEAM</p><h1>文件有序，<br>交付从容。</h1><p>从团队资料到更新制品，<br>让每一份文件都有可靠的归处。</p><div class="login-features"><span><Icon name="shield" /> 权限保护</span><span><Icon name="transfer" /> 断点续传</span><span><Icon name="package" /> 制品管理</span></div></div><small>私有文件空间 / 稳定的公开更新路径</small></section><section class="login-form-side"><form class="login-form" @submit.prevent="login"><span class="login-emblem"><Icon name="folder" :size="27" /></span><h2>欢迎回到工作空间</h2><p>使用团队管理员分配的账号登录。</p><Feedback :error="error" :request-id="requestId" /><label>账号<input v-model="username" name="username" autocomplete="username" autofocus required maxlength="100" placeholder="输入账号" /></label><label>密码<input v-model="password" name="password" type="password" autocomplete="current-password" required placeholder="输入密码" /></label><button class="button primary login-submit" :disabled="busy">{{ busy ? '正在登录…' : '登录工作空间' }}<Icon name="chevron" :size="18" /></button><p class="form-footnote"><Icon name="shield" :size="15" /> 此空间不开放注册，请联系管理员获取账号。</p></form></section></div></template>
