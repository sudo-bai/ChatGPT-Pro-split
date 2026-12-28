import { WeeklySplit } from '../../index.mjs'
await WeeklySplit({ directory: process.env.HOME }, { port: Number(process.argv[2]) })
console.log('listening')
