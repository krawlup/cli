import { parse } from '@babel/parser'
import { NodeTypes, parse as parseVue, type ElementNode } from '@vue/compiler-dom'
import type { Workspace } from './workspace.js'

type Node = {type:string; [key:string]:unknown}
function node(value:unknown):value is Node {
  return !!value && typeof value==='object' && typeof (value as Node).type==='string'
}

// An omitted field is safe. A spread, computed key or indirect object may
// provide that field at runtime, so it cannot establish absence.
function field(object:unknown,name:string):unknown {
  if (!node(object) || object.type!=='ObjectExpression' || !Array.isArray(object.properties)) return null
  let result:unknown
  for (const prop of object.properties) {
    if (!node(prop) || prop.computed || !node(prop.key)) return null
    if ((prop.key.name ?? prop.key.value)===name) {
      if (result!==undefined || prop.type!=='ObjectProperty') return null
      result=prop.value
    }
  }
  return result
}

function configSyntax(source:string) {
  return parse(source,{sourceType:'module',plugins:['typescript']}).program.body
}

function nuxtOptions(body:ReturnType<typeof configSyntax>) {
  const exp=body.find(item=>item.type==='ExportDefaultDeclaration')
  if (!exp || exp.type!=='ExportDefaultDeclaration') return null
  const decl=exp.declaration
  return decl.type==='CallExpression' && decl.callee.type==='Identifier' && decl.callee.name==='defineNuxtConfig'
    ? decl.arguments[0] : decl
}

// runtimeConfig.public contains client settings, unrelated to dir.public.
export function nuxtPublicFolder(source:string) {
  try {
    const config=nuxtOptions(configSyntax(source))
    if (!config || ['rootDir','extends','layers','$production','$development','$env'].some(key=>field(config,key)!==undefined)) return
    const dir=field(config,'dir')
    const folder=dir===undefined ? undefined : field(dir,'public')
    if (folder===undefined) return 'public'
    if (!node(folder) || folder.type!=='StringLiteral' || typeof folder.value!=='string') return
    return /^(?:\.\/)?((?:app\/)?public)\/?$/.exec(folder.value)?.[1]
  } catch { return }
}

function configConflict(body:ReturnType<typeof configSyntax>,layout:'app'|'root'|'src',hasAppSources:boolean,purpose:'head'|'canonical'|'map',pagePath?:string) {
  const config=nuxtOptions(body)
  if (!config) return true
  const requireSite=purpose!=='head'
  if (pagePath || purpose==='map') {
    const ssr=field(config,'ssr')
    if (ssr!==undefined && !(node(ssr) && ssr.type==='BooleanLiteral' && ssr.value===true)) return true
  }
  if (pagePath) {
    const route='/'+pagePath.replace(/\.vue$/,'').replace(/(^|\/)index$/,'')
    const nitro=field(config,'nitro')
    for (const rules of [field(config,'routeRules'),nitro===undefined ? undefined : field(nitro,'routeRules')]) {
      if (rules===undefined) continue
      if (!node(rules) || rules.type!=='ObjectExpression' || !Array.isArray(rules.properties)) return true
      for (const prop of rules.properties) {
        if (!node(prop) || prop.computed || !node(prop.key) || prop.key.type!=='StringLiteral') return true
        const pattern=String(prop.key.value)
        // Exact routes are independent. For dynamic patterns only rule out
        // pages outside the literal prefix, including the root of a glob.
        const prefix=pattern.split(/[*:]/,1)[0]
        const matches=prefix===pattern ? route.replace(/\/$/,'')===pattern.replace(/\/$/,'')
          : route.startsWith(prefix) || route===prefix.replace(/\/$/,'')
        if (!matches) continue
        if (purpose==='canonical' || field(prop.value,'redirect')!==undefined || field(prop.value,'proxy')!==undefined) return true
        const rendering=field(prop.value,'ssr')
        if (rendering!==undefined && !(node(rendering) && rendering.type==='BooleanLiteral' && rendering.value===true)) return true
      }
    }
  }
  if (purpose==='map') {
    const nitro=field(config,'nitro')
    for (const rules of [field(config,'routeRules'),nitro===undefined ? undefined : field(nitro,'routeRules')]) {
      if (rules===undefined) continue
      if (!node(rules) || rules.type!=='ObjectExpression' || !Array.isArray(rules.properties)) return true
      for (const prop of rules.properties) {
        if (!node(prop) || prop.computed || !node(prop.key) || prop.key.type!=='StringLiteral') return true
        const route=String(prop.key.value)
        if (!/^\/[\w./-]+$/.test(route) || /^\/(?:docs|contact|pricing|features|llms\.txt)\/?$/i.test(route)) return true
      }
    }
  }
  if (requireSite) {
    const site=field(config,'site')
    const indexable=field(site,'indexable')
    if (indexable!==undefined && !(node(indexable) && indexable.type==='BooleanLiteral' && indexable.value===true)) return true
    const url=field(site,'url')
    if (!node(url) || url.type!=='Identifier' || url.name!=='siteUrl') return true
  }
  if (requireSite || layout==='app' || hasAppSources && layout==='root') {
    for (const key of ['rootDir','extends','dir','pages','hooks','router','layers','i18n','future','$production','$development','$env'])
      if (field(config,key)!==undefined) return true
  }
  const src=field(config,'srcDir')
  // Nuxt 4 defaults to app/ when it contains source files. A root
  // pages/ tree can still be active with an explicit srcDir of ".".
  if (layout==='app' || layout==='root' && (hasAppSources || src!==undefined)) {
    const explicit=node(src) && src.type==='StringLiteral' ? src.value : undefined
    if (layout==='app') {
      if (src!==undefined && !/^(?:\.\/)?app\/?$/.test(String(explicit))) return true
    } else if (explicit!=='.' && explicit!=='./') return true
  }
  const app=field(config,'app')
  if (app===undefined) return false
  const head=field(app,'head')
  if (head===undefined) return false
  const links=field(head,'link')
  if (links===undefined) return false
  if (!node(links) || links.type!=='ArrayExpression' || !Array.isArray(links.elements)) return true
  return links.elements.some(link=>{
    const rel=field(link,'rel')
    return !node(rel) || rel.type!=='StringLiteral' || /\bcanonical\b/i.test(String(rel.value))
  })
}

function dynamicHead(value:unknown):boolean {
  if (Array.isArray(value)) return value.some(dynamicHead)
  if (!node(value)) return false
  if (value.type==='CallExpression' && node(value.callee) && value.callee.name==='useHead')
    return !Array.isArray(value.arguments) || field(value.arguments[0],'link')!==undefined || dynamicHead(value.arguments)
  if (value.type==='Identifier' && value.name==='useHead') return true
  return Object.values(value).some(dynamicHead)
}

function sharedConflict(path:string,source:string) {
  if (/\b(?:canonical|noindex|useHeadSafe|useServerHead|useSeoMeta|useLocaleHead|onBeforeRouteLeave)\b|\blink\s*:|<(?:Link|Seo|Head)\b/i.test(source)) return true
  if (!/\buseHead\b/.test(source)) return false
  const scripts=path.endsWith('.vue')
    ? parseVue(source,{parseMode:'sfc'}).children.flatMap(n=>n.type===NodeTypes.ELEMENT && n.tag==='script'
      ? n.children.map(child=>child.loc.source) : [])
    : [source]
  return !scripts.length || scripts.some(script=>dynamicHead(parse(script,{sourceType:'module',plugins:['typescript','jsx']})))
}

export async function nuxtHead(workspace:Workspace,path:string,files:ReadonlySet<string>|readonly string[],requireSite=false) {
  const match=/^((?:.*\/)?)pages\/.+\.vue$/.exec(path)
  if (!match) return
  // A project may itself be named src or app. Prefer its own config.
  const direct=match[1]
  const parent=direct.replace(/(?:^|\/)(?:src|app)\/$/,part=>part.startsWith('/')?'/':'')
  let base=parent
  if (direct!==parent) for (const file of files) {
    if (file.startsWith(direct) && /^nuxt\.config\.[cm]?[jt]s$/.test(file.slice(direct.length))) {
      base=direct
      break
    }
  }
  const appPages=direct===base+'app/'
  let hasAppSources=false
  const shared:string[]=[], configs:string[]=[]
  for (const file of files) {
    if (!file.startsWith(base)) continue
    const relative=file.slice(base.length)
    if (/^app\/(?!router\.options|spa-loading-template\.html$)/.test(relative)) hasAppSources=true
    if (appPages && /^(?:app\/router\.options\.|layers\/|app\/package\.json$)/.test(relative)) return
    if (/^nuxt\.config\.[cm]?[jt]s$/.test(relative)) configs.push(file)
    if (/^(?:(?:src|app)\/)?(?:app\.vue|layouts\/.+\.vue|plugins\/.+\.[cm]?[jt]sx?|middleware\/.+\.global\.[cm]?[jt]s)$/i.test(relative))
      shared.push(file)
  }
  if (configs.length>1 || shared.length>16 || shared.some(p=>p.includes('middleware/'))) return
  try {
    let settings=configs.length ? await workspace.readVerificationSource(configs[0]) : undefined
    if (appPages && (!settings || !await usesNuxt4(workspace,base))) return
    if (settings!==undefined) {
      const parsed=parse(settings,{sourceType:'module',plugins:['typescript']})
      if (/\b(?:canonical|noindex)\b/i.test(settings) ||
          configConflict(parsed.program.body,appPages?'app':direct===base?'root':'src',hasAppSources,
            requireSite?'canonical':'head',path.slice(direct.length+'pages/'.length))) return
      if (requireSite) settings=canonicalConfig(settings,parsed.comments)
    }
    const sources=await Promise.all(shared.map(file=>workspace.readVerificationSource(file)))
    if (!sources.some((text,i)=>sharedConflict(shared[i],text))) return {settings}
  } catch { return }
}

async function usesNuxt4(workspace:Workspace,base:string) {
  const pkg=JSON.parse(await workspace.readVerificationSource(base+'package.json'))
  const versions=[pkg.dependencies?.nuxt,pkg.devDependencies?.nuxt].filter(v=>v!==undefined)
  return versions.length>0 && versions.every(v=>typeof v==='string' && /^[~^]?4(?:\.\d+){0,2}$/.test(v))
}

// Only an active top-level setup block supplies evidence. Keep the original
// offsets so comments, CRLFs and non-ASCII text survive a literal edit.
export function nuxtSetup(source:string) {
  try {
    const root=parseVue(source,{parseMode:'sfc'})
    const blocks=root.children.filter(n=>n.type===NodeTypes.ELEMENT)
    const scripts=blocks.filter(n=>n.tag==='script')
    const script=scripts[0]
    if (scripts.length!==1 || blocks.filter(n=>n.tag==='template').length>1 ||
        !script.props.some(p=>p.type===NodeTypes.ATTRIBUTE && p.name==='setup' && !p.value) ||
        script.props.some(p=>p.type!==NodeTypes.ATTRIBUTE ||
          !(p.name==='setup' || p.name==='lang' && ['js','ts'].includes(p.value?.content??'')))) return
    const text=script.children[0]
    if (script.children.length!==1 || text?.type!==NodeTypes.TEXT) return
    const code=text.loc.source
    const ts=script.props.some(p=>p.type===NodeTypes.ATTRIBUTE && p.name==='lang' && p.value?.content==='ts')
    const program=parse(code,{sourceType:'module',plugins:ts?['typescript']:[]}).program
    return {code,offset:text.loc.start.offset,program,template:blocks.find(n=>n.tag==='template')}
  } catch { return }
}

// Only discard parser-confirmed comments. Strings containing URLs or
// redirect rules must still participate in route ownership checks.
function canonicalConfig(source:string,comments:ReturnType<typeof parse>['comments']) {
  const parts:string[]=[]
  let offset=0
  for (const comment of comments??[]) {
    if (comment.start==null || comment.end==null) return
    parts.push(source.slice(offset,comment.start))
    offset=comment.end
  }
  return [...parts,source.slice(offset)].join(' ')
}

function staticData(value:unknown):boolean {
  if (!node(value)) return false
  if (['StringLiteral','NumericLiteral','BooleanLiteral','NullLiteral'].includes(value.type)) return true
  if (value.type==='ArrayExpression') return Array.isArray(value.elements) && value.elements.every(staticData)
  return value.type==='ObjectExpression' && Array.isArray(value.properties) &&
    value.properties.every(p=>node(p) && p.type==='ObjectProperty' && !p.computed && staticData(p.value))
}

// Exclude only literal same-site navigation in parsed click handlers.
// Never strip matching strings from scripts or unrelated directives.
function visitorClicks(element:ElementNode,ignore:(start:number,end:number)=>void) {
  for (const prop of element.props) {
    if (prop.type!==NodeTypes.DIRECTIVE || prop.name!=='on' || prop.arg?.type!==NodeTypes.SIMPLE_EXPRESSION ||
        !prop.arg.isStatic || prop.arg.content!=='click' || !prop.exp) continue
    const {loc}=prop.exp
    if (/^navigateTo\((['"])\/(?!\/)[\w/-]*\1\)$/.test(loc.source)) ignore(loc.start.offset,loc.end.offset)
  }
}

function automaticNavigation(source:string,template:ElementNode) {
  if (!/\bnavigateTo\b/i.test(source)) return false
  const clicks=new Set<number>()
  function visit(element:ElementNode) {
    visitorClicks(element,start=>clicks.add(start))
    for (const child of element.children) if (child.type===NodeTypes.ELEMENT) visit(child)
  }
  visit(template)
  return [...source.matchAll(/\bnavigateTo\b/gi)].some(match=>!clicks.has(match.index))
}

function publicationConflict(text:string) {
  return /\blocation\s*(?:\.\s*(?:assign|replace)\s*\(|(?:\.\s*href)?\s*=(?!=))|\bhttp[-_]?equiv\s*[:=]\s*['"]?refresh\b|\bnoindex\b|\brobots\s*:\s*['"]none['"]/i.test(text)
}

export function canonicalAnchor(source:string) {
  const setup=nuxtSetup(source)
  if (!setup?.template || publicationConflict(source) || setup.program.directives.length || automaticNavigation(source,setup.template)) return
  if (setup.program.body.some(item=>item.type==='ImportDeclaration' && item.specifiers.some(spec=>spec.local.name==='useSeoMeta'))) return
  const statement=setup.program.body.find(item=>item.type!=='ImportDeclaration' &&
    !(item.type==='VariableDeclaration' && item.kind==='const' &&
      item.declarations.every(d=>d.id.type==='Identifier' && staticData(d.init))))
  if (statement?.type!=='ExpressionStatement' || statement.start==null) return
  const call=statement.expression
  if (call.type!=='CallExpression' || call.callee.type!=='Identifier' || call.callee.name!=='useSeoMeta' ||
      call.arguments.length!==1 || field(call.arguments[0],'robots')!==undefined) return
  const anchor='useSeoMeta({'
  const start=setup.offset+statement.start
  if (source.startsWith(anchor,start) && source.indexOf(anchor)===start && source.lastIndexOf(anchor)===start &&
      (start===setup.offset || source[start-1]==='\n')) return anchor
}

// A sample in a comment, template, or callback cannot authorize publication.
export function homepageSummary(source:string):string|undefined {
  try {
    const setup=nuxtSetup(source)
    if (!setup) return
    const {code,program}=setup
    if (code.match(/\buseSeoMeta\b/g)?.length!==1 || /\b(?:useServerSeoMeta|useServerHead)\b/.test(code)) return
    const calls=program.body.flatMap(item=>{
      if (item.type!=='ExpressionStatement') return []
      const call=item.expression
      return call.type==='CallExpression' && call.callee.type==='Identifier' && call.callee.name==='useSeoMeta' ? [call] : []
    })
    if (calls.length!==1 || calls[0].arguments.length!==1) return
    const description=field(calls[0].arguments[0],'description')
    if (!node(description) || description.type!=='StringLiteral' || typeof description.value!=='string') return
    const value=description.value.trim()
    if (/^[^\\\x00-\x1f<>\x60{}[\]]{40,320}$/u.test(value)) return value
  } catch { return }
}

export async function publicPageDirectory(workspace:Workspace,paths:string[],configPath:string,url:string) {
  const base=configPath.slice(0,configPath.lastIndexOf('/')+1)
  const files=new Set(paths)
  const app=files.has(base+'app/pages/index.vue')
  const pages=base+(app?'app/pages/':'pages/')
  if (!files.has(pages+'index.vue') || !paths.some(p=>p.startsWith(base+'public/'))) return
  const relative=paths.filter(p=>p.startsWith(base)).map(p=>p.slice(base.length))
  if (relative.some(p=>/^(?:(?:app\/)?middleware\/.*\.global\.|app\/router\.options|layers\/|app\/package\.json$|server\/middleware\/)/.test(p))) return
  try {
    if (app && !await usesNuxt4(workspace,base)) return
    const settings=await workspace.readVerificationSource(configPath)
    const body=configSyntax(settings)
    const statements=body.filter(item=>item.type!=='ImportDeclaration')
    if (statements.length!==2 || statements[1].type!=='ExportDefaultDeclaration') return
    const first=statements[0]
    if (first?.type!=='VariableDeclaration' || first.kind!=='const' || first.declarations.length!==1) return
    const {id,init}=first.declarations[0]
    if (id.type!=='Identifier' || id.name!=='siteUrl' || init?.type!=='StringLiteral') return
    const origin=init.value.replace(/\/$/,'')
    if (!/^https:\/\/[a-z0-9.-]+$/.test(origin) || url!==origin+'/llms.txt') return
    const hasApp=relative.some(p=>/^app\/(?!router\.options|spa-loading-template\.html$)/.test(p))
    if (configConflict(body,app?'app':'root',hasApp,'map') || publicationConflict(settings)) return
    if (/\b(?:baseURL|publicDir|trailingSlash|publicAssets|redirects)\b|llms\.txt/i.test(settings)) return
    const shell=base+(app?'app/':'')
    for (const file of [shell+'app.vue',shell+'App.vue',shell+'layouts/default.vue',shell+'layouts/public.vue']) {
      if (files.has(file) && !publicPageSource(await workspace.readVerificationSource(file),'shared')) return
    }
    return {base,pages,origin}
  } catch { return }
}

export function publicPageSource(source:string,role:'page'|'shared'='page') {
  try {
    // Ignore actual template comments only. A script string containing
    // comment delimiters must never hide a later redirect or middleware.
    const root=parseVue(source,{parseMode:'sfc'})
    const blocks=root.children.filter(n=>n.type===NodeTypes.ELEMENT)
    const templates=blocks.filter(n=>n.tag==='template')
    if (blocks.some(n=>['template','script'].includes(n.tag) && n.props.some(p=>p.type===NodeTypes.ATTRIBUTE && p.name==='src'))) return false
    if (templates.length>1 || role==='page' && !templates.length) return false
    if (templates.length && !templates[0].children.some(n=>n.type!==NodeTypes.COMMENT && n.loc.source.trim())) return false
    let blocked=false
    const ignored:Array<[number,number]>=[]
    const visit=(parent:typeof root|Extract<(typeof root.children)[number],{type:NodeTypes.ELEMENT}>)=>{
      for (const child of parent.children) {
        if (child.type===NodeTypes.COMMENT) ignored.push([child.loc.start.offset,child.loc.end.offset])
        else if (child.type===NodeTypes.ELEMENT) {
          if (child.tag.toLowerCase()==='meta') {
            const attributes=new Map(child.props.flatMap(prop=>prop.type===NodeTypes.ATTRIBUTE
              ? [[prop.name.toLowerCase(),prop.value?.content.trim().toLowerCase()] as const] : []))
            if (/^(?:robots|googlebot|bingbot)$/.test(attributes.get('name')??'') &&
                /\b(?:none|noindex)\b/.test(attributes.get('content')??'')) blocked=true
          }
          visitorClicks(child,(start,end)=>ignored.push([start,end]))
          visit(child)
        }
      }
    }
    visit(root)
    if (blocked) return false
    let start=0
    const parts:string[]=[]
    for (const [left,right] of ignored) {
      parts.push(source.slice(start,left))
      start=right
    }
    const content=[...parts,source.slice(start)].join(' ')
    if (publicationConflict(content)) return false
    if (/\b(?:middleware|noindex|redirect|navigateTo|definePageMeta|defineRouteRules|requiresAuth|addRouteMiddleware|onBeforeRouteLeave|useHeadSafe)\b|\brouter\s*\.\s*(?:push|replace|beforeEach)\b/i.test(content)) return false
    return role==='shared' || !/\b(?:auth|private|useRouter)\b/i.test(content)
  } catch { return false }
}
