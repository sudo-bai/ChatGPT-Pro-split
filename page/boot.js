;(async () => {
  await magpie.ready
  const options = await magpie.options.get() || {}
  const port = Number(options.port ?? 3489)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('port')
  // One local panel capability, unrelated to the model keys. Kept by
  // Magpie, passed through a fragment so proxies never log it in the URL.
  let proof = options.panelToken
  if (!/^[0-9a-f]{64}$/.test(proof || '')) {
    proof = Array.from(crypto.getRandomValues(new Uint8Array(32)),
      (b) => b.toString(16).padStart(2, '0')).join('')
    await magpie.options.set({ ...options, panelToken: proof })
  }
  const root = magpie.service || 'http://127.0.0.1:' + port + '/'
  location.replace(root + '#' + proof)
})().catch(() => {
  document.getElementById('message').textContent = '无法打开额度面板。请检查插件选项和端口后重试。'
})
