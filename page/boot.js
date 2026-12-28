;(async () => {
  await magpie.ready
  if (magpie.service) return location.replace(magpie.service)
  const options = await magpie.options.get()
  const port = Number(options?.port ?? 3489)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('port')
  location.replace('http://127.0.0.1:' + port + '/')
})().catch(() => {
  document.getElementById('message').textContent = '无法连接额度服务。请检查插件端口和运行状态。'
})
