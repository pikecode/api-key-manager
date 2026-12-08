const { executeWithEnv } = require('../../utils/env-launcher');
const { executeCodexWithEnv } = require('../../utils/codex-launcher');
const { executeAntigravityWithEnv } = require('../../utils/antigravity-launcher');

async function launchProviderProcess(provider, selectedLaunchArgs, options = {}) {
  if (provider.ideName === 'codex') {
    await executeCodexWithEnv(provider, selectedLaunchArgs, options);
    return;
  }

  if (provider.ideName === 'antigravity') {
    await executeAntigravityWithEnv(provider, selectedLaunchArgs, options);
    return;
  }

  await executeWithEnv(provider, selectedLaunchArgs, options);
}

async function markProviderAsCurrent(configManager, provider, lastUsedArgs = []) {
  const latestProvider = await getLatestProvider(configManager, provider);
  await configManager.activateProvider(latestProvider.name, lastUsedArgs);
  return typeof configManager.getProvider === 'function'
    ? configManager.getProvider(latestProvider.name)
    : latestProvider;
}

async function getLatestProvider(configManager, provider) {
  if (typeof configManager.load === 'function') {
    await configManager.load(true);
  }

  const latestProvider =
    typeof configManager.getProvider === 'function'
      ? configManager.getProvider(provider.name)
      : provider;

  if (!latestProvider) {
    throw new Error(`供应商 '${provider.name}' 不存在\n使用 'akm list' 查看所有已配置的供应商`);
  }

  return latestProvider;
}

module.exports = {
  launchProviderProcess,
  markProviderAsCurrent,
  getLatestProvider
};
