'use strict'
const $ = id => document.getElementById(id)
const node = (tag, text) => { const e = document.createElement(tag); if (text) e.textContent = text; return e }
const permissions = ['读取会话', '创建会话', '发送与引导', '审批与追问', '停止当前轮', '核对未知结果', '修改模型选项']
let qrUrl
async function action(value) {
  const result = await window.__TAURI__.core.invoke('desktop_action', { action: value })
  if (!result.ok) throw Error('操作未获确认')
  return result.value
}
async function perform(fn) { try { await fn(); $('notice').textContent = '已确认。'; } catch { $('notice').textContent = '操作未获确认，请检查 Bridge 是否运行并刷新状态。'; } }
async function refresh() {
  const s = await action({ type: 'status' })
  $('status').textContent = `电脑 ${s.deviceId}\n控制修订 ${s.controlRevision}\n离线测试 ${s.offlineTest ? '开启' : '关闭'}\n真实产品通过 ${s.realProductCompatibility}`
  $('offers').replaceChildren()
  for (const offer of s.offers.filter(o => o.sas && !o.confirmed)) {
    const row = node('div'), digits = node('p', offer.sas), button = node('button', '手机数字一致，确认此设备'); digits.className = 'sas'
    button.onclick = () => perform(async () => { await action({ type: 'confirm', offerId: offer.offerId, sas: offer.sas }); await refresh() })
    row.append(digits, button); $('offers').append(row)
  }
  $('devices').replaceChildren()
  for (const device of s.devices) {
    const field = node('fieldset'), legend = node('legend', `手机 ${device.clientDeviceId.slice(0, 12)}`); field.append(legend)
    const rows = []
    for (const [projectIndex, project] of s.projects.entries()) for (const [profileIndex, profile] of s.profiles.entries()) {
      const group = node('fieldset'); group.append(node('legend', `${project.display_name} · ${profile.display_name}`))
      const old = device.grants.find(g => g.environment === project.environment && g.project === project.id && g.profile === profile.id)
      const choices = permissions.map((name, index) => { const label = node('label', name), input = node('input'); input.type = 'checkbox'; input.checked = !!old?.permissions.includes(index + 1); label.prepend(input); group.append(label); return input })
      rows.push({ projectIndex, profileIndex, choices }); field.append(group)
    }
    const save = node('button', '保存选定授权'), revoke = node('button', '撤销此手机')
    save.onclick = () => perform(async () => { const grants = rows.map(r => ({ projectIndex: r.projectIndex, profileIndex: r.profileIndex, permissions: r.choices.flatMap((input, i) => input.checked ? [i + 1] : []) })).filter(g => g.permissions.length); await action({ type: 'setGrants', clientDeviceId: device.clientDeviceId, pairingEpoch: device.pairingEpoch, grants }); await refresh() })
    revoke.onclick = () => perform(async () => { if (confirm('撤销此手机的全部权限？')) { await action({ type: 'revoke', clientDeviceId: device.clientDeviceId, pairingEpoch: device.pairingEpoch }); await refresh() } })
    field.append(save, revoke); $('devices').append(field)
  }
}
$('pair').onclick = () => perform(async () => { const offer = await action({ type: 'createOffer', endpoint: $('endpoint').value }); if (qrUrl) URL.revokeObjectURL(qrUrl); qrUrl = URL.createObjectURL(new Blob([offer.qrSvg], { type: 'image/svg+xml' })); const image = node('img'); image.src = qrUrl; image.alt = '仅供当前手机扫描的配对码'; $('qr').replaceChildren(image); await refresh() })
$('refresh').onclick = () => perform(refresh)
// Do not rebuild permission controls while the user is editing them.
setInterval(() => { if (!$('devices').contains(document.activeElement)) void perform(async () => { const s = await action({type:'status'}); if (s.offers.some(o => o.sas && !o.confirmed)) await refresh() }) }, 2500)
void perform(refresh)
