'use strict';
var obsidian = require('obsidian');

const DEFAULT_SETTINGS = {
  email: '',
  password: '',
  targetFolder: 'Meetings',
};

const API_BASE = 'https://otter.ai/forward/api/v1';

async function getCsrfToken() {
  const res = await obsidian.requestUrl({ url: API_BASE + '/login_csrf', method: 'GET', throw: false });
  if (res.status !== 200) throw new Error('Failed to get CSRF token: ' + res.status);
  var setCookie = res.headers['set-cookie'] || '';
  var match = (Array.isArray(setCookie) ? setCookie.join('; ') : setCookie).match(/csrftoken=([^;,]+)/);
  if (!match) throw new Error('No CSRF token found.');
  return match[1];
}

async function login(email, password) {
  const csrfToken = await getCsrfToken();
  const b64 = btoa(email + ':' + password);
  const res = await obsidian.requestUrl({
    url: API_BASE + '/login?username=' + encodeURIComponent(email),
    method: 'GET',
    headers: { 'Authorization': 'Basic ' + b64, 'x-csrftoken': csrfToken, 'Cookie': 'csrftoken=' + csrfToken },
    throw: false,
  });
  if (res.status !== 200) throw new Error('Otter login failed: ' + res.status + '. Check your email and password.');
  const data = res.json;
  const userid = (data && data.user && (data.user.id || data.user.userid)) || (data && data.userid);
  if (!userid) throw new Error('Login succeeded but no user ID returned.');
  var setCookie = res.headers['set-cookie'] || '';
  var cookieStr = Array.isArray(setCookie)
    ? setCookie.map(function(c) { return c.split(';')[0]; }).join('; ')
    : setCookie.split(',').map(function(c) { return c.trim().split(';')[0]; }).join('; ');
  if (cookieStr.indexOf('csrftoken') === -1) cookieStr += '; csrftoken=' + csrfToken;
  return { cookie: cookieStr, userid: userid };
}

async function getSpeeches(session) {
  const res = await obsidian.requestUrl({
    url: API_BASE + '/speeches?userid=' + session.userid + '&page_size=10',
    method: 'GET', headers: { 'Cookie': session.cookie }, throw: false,
  });
  if (res.status !== 200) throw new Error('Failed to fetch recordings: ' + res.status);
  return (res.json && res.json.speeches) || [];
}

async function getSpeech(session, otid) {
  const res = await obsidian.requestUrl({
    url: API_BASE + '/speech?otid=' + otid,
    method: 'GET', headers: { 'Cookie': session.cookie }, throw: false,
  });
  if (res.status !== 200) throw new Error('Failed to fetch recording detail: ' + res.status);
  return res.json && res.json.speech;
}

// Confirmed response shape: { abstract_summary: { short_summary: "..." } }
async function getOverview(session, otid) {
  try {
    const res = await obsidian.requestUrl({
      url: API_BASE + '/abstract_summary?otid=' + otid,
      method: 'GET', headers: { 'Cookie': session.cookie }, throw: false,
    });
    if (res.status === 200 && res.json && res.json.abstract_summary) {
      return res.json.abstract_summary.short_summary || null;
    }
  } catch(e) {}
  return null;
}

function safeArray(val) {
  if (Array.isArray(val)) return val;
  if (val && typeof val === 'object') return Object.values(val);
  return [];
}

function buildOutline(speech) {
  var sections = safeArray(speech && speech.speech_outline);
  if (!sections.length) return '';
  return sections.map(function(section) {
    var header = '### ' + (section.text || 'Section');
    var bullets = safeArray(section.segments).map(function(seg) {
      return '- ' + (seg.text || '');
    }).join('\n');
    return header + (bullets ? '\n' + bullets : '');
  }).join('\n\n');
}

function buildTranscript(speech) {
  var lines = [];
  var transcripts = safeArray(speech && speech.transcripts);
  for (var i = 0; i < transcripts.length; i++) {
    var t = transcripts[i];
    var speaker = t.speaker_name
      || (t.speaker_model_label !== null && t.speaker_model_label !== undefined ? 'Speaker ' + t.speaker_model_label : null)
      || (t.label !== null && t.label !== undefined ? 'Speaker ' + t.label : 'Speaker');
    var secs = Math.floor((t.start_offset || 0) / 1000);
    var mins = Math.floor(secs / 60);
    var s = secs % 60;
    var ts = mins + ':' + (s < 10 ? '0' : '') + s;
    if (t.transcript && t.transcript.trim()) {
      lines.push('**' + speaker + '** (' + ts + '): ' + t.transcript.trim());
    }
  }
  return lines.join('\n\n');
}

async function fetchLatestRecording(email, password) {
  const session = await login(email, password);
  const speeches = await getSpeeches(session);
  if (!speeches.length) throw new Error('No recordings found in your Otter account.');
  const latest = speeches.find(function(s) { return s.process_finished; }) || speeches[0];
  const otid = latest.otid || latest.speech_id;

  const speech = await getSpeech(session, otid);
  const overview = await getOverview(session, otid);

  var ts = speech.start_time || speech.created_at || (Date.now() / 1000);
  var date = new Date(ts * 1000).toISOString().split('T')[0];

  return {
    title: speech.title || latest.title || 'Untitled Meeting',
    date: date,
    overview: overview || 'No summary available.',
    outlineMd: buildOutline(speech),
    transcriptText: buildTranscript(speech),
  };
}

function buildMarkdown(r, includeTranscript) {
  var md = '---\n'
    + 'title: "' + r.title + '"\n'
    + 'date: ' + r.date + '\n'
    + 'source: otter\n'
    + 'tags: [meeting, transcript]\n'
    + '---\n\n'
    + '## Overview\n' + r.overview + '\n\n'
    + (r.outlineMd ? '## Outline\n' + r.outlineMd + '\n\n' : '');
  if (includeTranscript) {
    md += '## Transcript\n' + (r.transcriptText || 'No transcript available.') + '\n';
  }
  return md;
}

class OtterSettingTab extends obsidian.PluginSettingTab {
  constructor(app, plugin) { super(app, plugin); this.plugin = plugin; }
  display() {
    var el = this.containerEl;
    el.empty();
    el.createEl('h2', { text: 'Otter Sync Settings' });
    new obsidian.Setting(el).setName('Otter Email').setDesc('Your otter.ai login email')
      .addText(function(t) {
        t.setPlaceholder('email@example.com').setValue(this.plugin.settings.email)
         .onChange(async function(v) { this.plugin.settings.email = v.trim(); await this.plugin.saveSettings(); }.bind(this));
      }.bind(this));
    new obsidian.Setting(el).setName('Otter Password').setDesc('Stored locally in your vault only')
      .addText(function(t) {
        t.inputEl.type = 'password';
        t.setValue(this.plugin.settings.password)
         .onChange(async function(v) { this.plugin.settings.password = v; await this.plugin.saveSettings(); }.bind(this));
      }.bind(this));
    new obsidian.Setting(el).setName('Target Folder').setDesc('Vault folder for new meeting notes')
      .addText(function(t) {
        t.setPlaceholder('Meetings').setValue(this.plugin.settings.targetFolder)
         .onChange(async function(v) { this.plugin.settings.targetFolder = v.trim(); await this.plugin.saveSettings(); }.bind(this));
      }.bind(this));
  }
}

class OtterSyncPlugin extends obsidian.Plugin {
  async onload() {
    await this.loadSettings();
    this.addSettingTab(new OtterSettingTab(this.app, this));

    // Ribbon 1: Full import (Overview + Outline + Transcript)
    this.addRibbonIcon('microphone', 'Import latest Otter recording (full)', function() {
      this.runImport(true);
    }.bind(this));

    // Ribbon 2: Summary only (Overview + Outline, no transcript)
    this.addRibbonIcon('file-text', 'Import latest Otter recording (summary only)', function() {
      this.runImport(false);
    }.bind(this));

    this.addCommand({
      id: 'otter-import-full',
      name: 'Import latest Otter recording (with transcript)',
      hotkeys: [{ modifiers: ['Mod', 'Shift'], key: 'O' }],
      callback: function() { this.runImport(true); }.bind(this),
    });
    this.addCommand({
      id: 'otter-import-summary',
      name: 'Import latest Otter recording (summary only)',
      hotkeys: [{ modifiers: ['Mod', 'Shift', 'Alt'], key: 'O' }],
      callback: function() { this.runImport(false); }.bind(this),
    });
  }

  async runImport(includeTranscript) {
    if (!this.settings.email || !this.settings.password) {
      new obsidian.Notice('Otter Sync: Add your email and password in Settings first.');
      return;
    }
    var label = includeTranscript ? 'full' : 'summary only';
    new obsidian.Notice('Fetching latest Otter recording (' + label + ')...');
    try {
      var recording = await fetchLatestRecording(this.settings.email, this.settings.password);
      var md = buildMarkdown(recording, includeTranscript);
      await this.ensureFolder(this.settings.targetFolder);
      var safeTitle = recording.title.replace(/[\\/:*?"<>|]/g, '').trim();
      var suffix = includeTranscript ? '' : ' (summary)';
      var filename = recording.date + ' - ' + safeTitle + suffix + '.md';
      var filepath = this.settings.targetFolder + '/' + filename;
      var existing = this.app.vault.getAbstractFileByPath(filepath);
      if (existing) { await this.app.vault.delete(existing); }
      var file = await this.app.vault.create(filepath, md);
      new obsidian.Notice('Note created: ' + filename);
      await this.app.workspace.getLeaf().openFile(file);
    } catch(e) {
      console.error('Otter Sync error:', e);
      new obsidian.Notice('Otter Sync failed: ' + e.message);
    }
  }

  async ensureFolder(folderPath) {
    var existing = this.app.vault.getAbstractFileByPath(folderPath);
    if (!existing) await this.app.vault.createFolder(folderPath);
  }
  async loadSettings() { this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData()); }
  async saveSettings() { await this.saveData(this.settings); }
}

module.exports = OtterSyncPlugin;