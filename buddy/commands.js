// Command labels are advisory. Every AI-suggested command needs separate native user approval.
// whole command names only: "format" is risky, "Format-Table" (just tidies the output) is not
const DANGER_RE = /(?<![\w-])(remove-item|rm|del|erase|rd|rmdir|ri|format|format-volume|clear-disk|diskpart|initialize-disk|stop-computer|restart-computer|shutdown|logoff|bcdedit|reg|remove-itemproperty|set-itemproperty|new-itemproperty|set-executionpolicy|invoke-expression|iex|invoke-command|invoke-webrequest|iwr|invoke-restmethod|irm|curl|wget|start-bitstransfer|bitsadmin|certutil|net|add-mppreference|set-mppreference|uninstall-\w+|remove-appxpackage|cipher|vssadmin|wbadmin|schtasks|sc|stop-process|taskkill|kill|spps|takeown|icacls|attrib|netsh|set-acl|clear-recyclebin|clear-content|set-content|out-file|move-item|rename-item|new-localuser|set-localuser|disable-\w+|enable-\w+|set-service|stop-service|new-service|mshta|rundll32|regsvr32|wscript|cscript|frombase64string|downloadstring|downloadfile)(?![\w-])|-enc\w*|>/i;
function commandRisk(cmd) {
  const c = String(cmd || '').trim();
  if (!c) return 'danger';
  if (DANGER_RE.test(c)) return 'danger';
  return 'change';
}

module.exports = { commandRisk };
