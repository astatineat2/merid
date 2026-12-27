import { resolve } from 'node:path';

export const CODEX_PLUGIN_ID = 'codex-dual-bridge';
const slash = path => path.replaceAll('\\', '/');
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonempty = value => typeof value === 'string' && value.trim().length > 0;

export function codexPluginPaths(codexHome) {
  const pluginDir = slash(resolve(slash(codexHome), 'plugins', CODEX_PLUGIN_ID));
  const manifestDir = `${pluginDir}/.codex-plugin`;
  const skillsDir = `${pluginDir}/skills`;
  return {
    pluginDir,
    manifestDir,
    manifest: `${manifestDir}/plugin.json`,
    mcpConfig: `${pluginDir}/.mcp.json`,
    skillsDir,
    skillFile: `${skillsDir}/${CODEX_PLUGIN_ID}/SKILL.md`,
  };
}

export function buildCodexPluginManifest({version = '1.0.0'} = {}) {
  if (!nonempty(version)) throw Error('version must be a non-empty string');
  return {
    name: CODEX_PLUGIN_ID,
    version,
    description: '多模型协同编排工作台（Codex / Claude / DSH / Antigravity）',
    mcpServers: './.mcp.json',
    skills: './skills/',
    interface: {
      displayName: '经纬 · Merid',
      shortDescription: '多模型协同编排工作台',
      category: 'Developer Tools',
    },
  };
}

export function buildCodexPluginMcpConfig({serverPath} = {}) {
  if (!nonempty(serverPath)) throw Error('serverPath must be a non-empty string');
  return {
    mcpServers: {
      [CODEX_PLUGIN_ID]: { command: 'node', args: [slash(serverPath)] },
    },
  };
}

export function renderCodexPluginManifest(opts) {
  return JSON.stringify(buildCodexPluginManifest(opts), null, 2) + '\n';
}

export function renderCodexPluginMcpConfig(opts) {
  return JSON.stringify(buildCodexPluginMcpConfig(opts), null, 2) + '\n';
}

export function validateCodexPluginManifest(data) {
  if (!object(data) || data.name !== CODEX_PLUGIN_ID || !nonempty(data.version)) {
    throw Error('Invalid Codex plugin manifest identity');
  }
  if (data.mcpServers !== './.mcp.json') {
    throw Error('Codex plugin manifest mcpServers must point to ./.mcp.json');
  }
  if (data.skills !== './skills/') {
    throw Error('Codex plugin manifest skills must point to ./skills/');
  }
  return data;
}

export function validateCodexPluginMcpConfig(data) {
  const server = data?.mcpServers?.[CODEX_PLUGIN_ID];
  if (!object(data) || !object(data.mcpServers) || !object(server) || server.command !== 'node' ||
      !Array.isArray(server.args) || server.args.length !== 1 || !nonempty(server.args[0])) {
    throw Error('Invalid Codex plugin .mcp.json server');
  }
  return data;
}
