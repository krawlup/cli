import {it,expect} from 'vitest'
import {mkdtemp,readdir,rm,writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {Workspace} from '../src/agent/workspace.js'

// Explicit opt-in. Exercises real npm in a disposable Linux sandbox only.
it.skipIf(process.platform!=='linux' || process.env.KRAWLUP_TEST_PUBLIC_NPM!=='1').each(['ci','install'] as const)(
  'installs a real compiler with npm %s, reuses it offline and leaves the checkout clean',async operation=>{
    const root=await mkdtemp(join(tmpdir(),'forge-npm-'))
    const workspace=new Workspace(root,['.'])
    try {
      const manifest={devDependencies:{typescript:'5.9.3'},scripts:{
        typecheck:'tsc --noEmit --skipLibCheck page.ts',build:'tsc --skipLibCheck page.ts',
        postinstall:'node -e "process.exit(1)"'}}
      await writeFile(join(root,'package.json'),JSON.stringify(manifest))
      if(operation==='ci') await writeFile(join(root,'package-lock.json'),JSON.stringify({
        lockfileVersion:3,packages:{'':manifest,'node_modules/typescript':{
          version:'5.9.3',resolved:'https://registry.npmjs.org/typescript/-/typescript-5.9.3.tgz',
          integrity:'sha512-jl1vZzPDinLr9eUt3J/t7V6FgNEw9QjvBPdysz9KfQDD41fQrC2Y4vKQdiaUpFT4bXlb1RHhLpp8wtm6M5TgSw==',
          bin:{tsc:'bin/tsc',tsserver:'bin/tsserver'},dev:true,
        }},
      }))
      await writeFile(join(root,'page.ts'),'const title: string = 42')
      const initial=await readdir(root)
      const check=(await workspace.typeCheckFor('page.ts'))!
      expect((await workspace.buildPreflight('.','typecheck'))?.install).toBe(operation)
      await workspace.runFindingCheck('.','npm',[operation],undefined,check.revision)
      expect((await workspace.buildPreflight('.'))?.missing).toBeUndefined()
      const files=new Map<string,string>()
      const run=()=>workspace.runFindingCheck('.','npm',check.args,undefined,check.revision,files)
      expect(await run()).toContain('TS2322')
      await writeFile(join(root,'page.ts'),'const title: string = "Home"')
      expect(await run()).toMatch(/^Exit 0/)
      expect(files.get('page.ts')).toBe(await workspace.fileDigest('page.ts'))
      expect(await workspace.runFindingCheck('.','npm',['run','build'],undefined,check.revision)).toMatch(/^Exit 0/)
      expect(await readdir(root)).toEqual(initial)
      await workspace.close()
      expect((await workspace.buildPreflight('.','typecheck'))?.install).toBe(operation)
    } finally {
      await workspace.close()
      await rm(root,{recursive:true,force:true})
    }
  },210000)
