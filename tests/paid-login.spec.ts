import {afterEach,expect,it,vi} from 'vitest'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
let home:string
afterEach(async()=>{vi.unstubAllGlobals();vi.unstubAllEnvs();await rm(home,{recursive:true,force:true})})
it('renews once across concurrent requests and discards a paid result after logout',async()=>{
 home=await mkdtemp(join(tmpdir(),'renew-'))
 vi.stubEnv('HOME',home);vi.stubEnv('KRAWLUP_KEY','');vi.stubEnv('KRAWLUP_SKIP_DEVICE_FILE','1')
 const auth=await import('../src/api/session.js')
 const {hosted}=await import('../src/agent/forge-transport.js')
 const api='https://api.krawlup.com'
 await auth.setSession({kind:'oauth',clientId:'client',api,expiresAt:0,accessToken:'initial',refreshToken:'refresh'})
 let renew=0,paid=0
 let finish!: (value: Response) => void
 const response = new Promise<Response>(resolve => { finish = resolve })
 vi.stubGlobal('fetch',vi.fn(async(url:string,init:RequestInit)=>{
   const path=new URL(url).pathname
   if(path.includes('well-known'))return Response.json({token_endpoint:api+'/token',authorization_endpoint:api+'/auth',registration_endpoint:api+'/register'})
   if(path.endsWith('/token')){renew++;return Response.json({access_token:'new',refresh_token:'new-refresh',expires_in:3600})}
   expect(new Headers(init.headers).get('authorization')).toBe('Bearer new')
   if(path.endsWith('/turns')){paid++;return response}
   return Response.json({available:1})
 }))
 const pending=hosted('tasks/example/turns',{requestId:'fixture'})
 await Promise.all([hosted('credits'),hosted('usage')])
 await vi.waitFor(()=>expect(paid).toBe(1))
 await auth.takeSessionForLogout()
 finish(Response.json({queued:true}))
 await expect(pending).rejects.toThrow(/sign-in changed/i)
 await expect(hosted('credits')).rejects.toThrow(/krawlup login/)
 expect(auth.getSession()).toBeNull()
 expect(renew).toBe(1);expect(paid).toBe(1)
})
