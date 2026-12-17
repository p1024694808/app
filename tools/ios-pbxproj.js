const fs = require('node:fs');
const plist = require('plist');

function readPlist(filename) {
  return fs.existsSync(filename) ? plist.parse(fs.readFileSync(filename, 'utf8')) : {};
}

function writePlist(filename, data) {
  fs.writeFileSync(filename, plist.build(data) + '\n');
}

function createPbxprojEditor(projectFile) {
  let content = fs.readFileSync(projectFile, 'utf8');

  function object(objectId) {
    const pattern = new RegExp('^\\t\\t' + objectId + '(?: /\\*.*?\\*/)? = \\{\\n[\\s\\S]*?^\\t\\t\\};', 'm');
    const match = content.match(pattern);
    if (!match) throw new Error('Missing Xcode project object ' + objectId);
    return match[0];
  }

  function field(blob, name) {
    const found = blob.match(new RegExp('^\\s*' + name + ' = ([^;]+);', 'm'));
    return found?.[1].split(' /*')[0].replace(/^"|"$/g, '');
  }

  function appendList(objectId, name, value) {
    const before = object(objectId);
    const anchor = '\n\t\t\t' + name + ' = (';
    if (!before.includes(anchor)) throw new Error('Missing Xcode list ' + name);
    const close = before.indexOf('\n\t\t\t);', before.indexOf(anchor));
    if (close < 0) throw new Error('Unclosed Xcode list ' + name);
    const updated = before.slice(0, close) + '\n\t\t\t\t' + value + ',' + before.slice(close);
    content = content.replace(before, updated);
  }

  function addSection(name, entries) {
    const end = '/* End ' + name + ' section */';
    if (content.includes(end)) {
      content = content.replace(end, entries + '\n' + end);
    } else {
      const anchor = '/* Begin PBXFileReference section */';
      content = content.replace(anchor, '/* Begin ' + name + ' section */\n' + entries + '\n/* End ' + name + ' section */\n\n' + anchor);
    }
  }

  function findHostTarget() {
    const hostId = content.match(/^\t\t([A-F0-9]{24}) \/\* App \*\/ = {\n\t\t\tisa = PBXNativeTarget;/m)?.[1];
    const projectId = field(content, 'rootObject');
    if (!hostId || !projectId) throw new Error('Missing Capacitor App target');
    const configList = object(field(object(hostId), 'buildConfigurationList'));
    const hostConfigs = [...configList.matchAll(/^\s*([A-F0-9]{24}) \/\* (Debug|Release) \*\/,/gm)]
      .map(match => ({ objectId: match[1], name: match[2] }));
    if (hostConfigs.length !== 2) throw new Error('Expected Debug and Release App configurations');
    return { hostId, projectId, hostConfigs };
  }

  return {
    get text() { return content; },
    set text(v) { content = v; },
    includes(str) { return content.includes(str); },
    replace(search, replacement) { content = content.replace(search, replacement); },
    object,
    field,
    appendList,
    addSection,
    findHostTarget,
    save() { fs.writeFileSync(projectFile, content); },
  };
}

module.exports = { createPbxprojEditor, readPlist, writePlist };
