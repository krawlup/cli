import { homedir, userInfo } from 'node:os'
import { posix, win32 } from 'node:path'

// Hard exclusions are evaluated on every component, before ignore rules.
// Neither a negated ignore pattern nor a user approval can lift them.
const localHomes = [homedir(), userInfo().homedir]
const HIDDEN = new Set(`
  coding-installation-key .git .hg .svn .ssh .ssh2 .aws .azure .gnupg .gpg .kube .docker .config .local .cache
  .password-store .terraform .terraform.d .pulumi .nuget .microsoft .aspnet .m2 .gradle
  .pki .vault .krawlup .codex .claude .cursor .vscode .idea .vs keychains appdata usersecrets
  .sops .htaccess .bashrc .zshrc .profile .bash_profile .bash_logout .ds_store .boto .gem
  .npm .yarn .cargo .rustup .android .firebase .vercel .netlify .gcloud .heroku .fly .wrangler
  .gemrc .kdbx .pg_service.conf .authinfo .vault-token .azuredevops .token .tokens .direnv
  .bash_sessions .zsh_sessions .mcp.json mcp.json .dockercfg .awsconfig .pnpmfile.cjs
  .bash_history .zsh_history .pgpass .my.cnf .git-credentials .gitconfig .htpasswd
  .netrc _netrc netrc .npmrc .pypirc .yarnrc .yarnrc.yml authorized_keys known_hosts
  global.asax shadow passwd google-services.json googleservice-info.plist
`.trim().split(/\s+/))
const PRIVATE = [
  /^\.env|^\.krawlup-write-|(?:^|[._-])(?:env(?:rc|ironment)?|dotenv|direnv)(?:$|[._~-])/i,
  /^(?:appsettings|appconfig|appsettingslocal|local\.settings|launchsettings|usersecrets|web\.config|settings\.local|config\.php|local\.properties|gradle\.properties|kubeconfig|wp-config|id_(?:rsa|dsa|ecdsa|ed25519|ed448|xmss))(?:$|[._~-])/i,
  /(?:^|[._-])(?:prod(?:uction)?|staging|development|local|tokens?|auth|connection|oauth|apikeys?|vault|passwd|shadow)\.(?:jsonc?|ini|json5|ya?ml|config|php|toml|properties|xml|txt)$/i,
  /\.(?:keytab|rdb|kubeconfig|asc|gpg|pgp|mobileprovision|jceks|p7b|p7c|p10|p7s|pkcs12|pkcs7|rsa|dsa|ed25519|ecdsa|age|tfplan|csr)(?:$|[._~-])/i,
  /(?:secret|credential|api[-_]?key|private[-_]?key|service[-_]?account|access[-_]?key|auth[-_]?token|access[-_]?token|refresh[-_]?token|password|passwd|keystore|connection[-_]?strings?)/i,
  /\.(?:pem|key|pkcs8|ppk|p8|p12|pfx|crt|cer|der|jks|keychain|kdbx?|ovpn|tfstate|tfvars|sqlite3?|db|dump|sql|bak|log|map)(?:$|[.~_-])/i,
  /^(?:host|function|nuget|web|app|machine|settings|database|config|firebase-adminsdk)(?:\.[^.]+)*\.(?:jsonc?|config|ini|ya?ml|xml|toml|properties)(?:$|[.~_-])/i,
  /^(?:application(?:-[^.]+)?\.(?:properties|ya?ml)|.*\.(?:publishsettings|pubxml|user|snk|dll\.config|exe\.config))(?:$|[.~_-])/i,
]
const GENERATED = new Set(['node_modules', 'vendor', 'dist', 'build', 'out', 'target', 'coverage', '__pycache__', '.venv', '.next', '.nuxt', '.output', '.cache'])
export function privatePath(name: string): boolean {
  const canonical = name.normalize('NFKC').replace(/[ .]+$/, '')
  const lower = canonical.toLowerCase()
  return HIDDEN.has(lower) || GENERATED.has(lower) || PRIVATE.some(pattern => pattern.test(canonical))
}

export function validatePath(path: string): string[] {
  const parts = path.split('/')
  if (path.length > 1024 || parts.some(part =>
    !part || part === '.' || part === '..' || /[\\<>:"|?*\p{C}]/u.test(part) ||
    /[ .]$|^(?:con|prn|aux|nul|(?:com|lpt)[1-9¹²³])(?:\.|$)/i.test(part) ||
    /~\d+(?:\.|$)/.test(part) || privatePath(part))) {
    throw new Error('Use a relative project path outside private and generated directories.')
  }
  return parts
}

export function assertSafeRoot(root: string, homes?: string[]): void {
  const windows = /^(?:[a-z]:|\\\\|\/\/)/i.test(root)
  const paths = windows ? win32 : posix
  const normalize = (p: string) => {
    const name = paths.normalize(p).replace(/[\\/]+$/, '')
    return windows || process.platform === 'darwin' ? name.toLowerCase() : name
  }
  const name = normalize(root)
  const accounts = homes ?? localHomes
  const unsafe = !paths.isAbsolute(root) || !name || paths.parse(paths.normalize(root)).root === paths.normalize(root) ||
    (windows && (!/^[a-z]:[\\/]/i.test(root) || /^[a-z]:\\(?:windows|program files(?: \(x86\))?|programdata|users(?:\\[^\\]+)?$)(?:\\|$)/i.test(name))) ||
    (!windows && (/^\/(?:root|home|users|volumes|mnt|tmp|var|opt|private|srv|private\/tmp|private\/var)$/i.test(name) ||
      /^\/(?:users|home|volumes|mnt)\/[^/]+$/i.test(name) ||
      /^\/(?:etc|bin|sbin|boot|dev|lib(?:32|64)?|proc|sys|run|usr|System|Library|Applications|private\/etc)(?:\/|$)/i.test(name))) ||
    accounts.some(home => {
      const target = normalize(home)
      return name === target || target.startsWith(name + paths.sep)
    }) || name.split(paths.sep).some(privatePath)
  if (unsafe) throw new Error('Open a project directory outside system, home, private and generated roots.')
}

// Secondary protection for credentials pasted into otherwise ordinary source.
// Names are checked before opening. No scanner can recognize all embedded data.
// Intentional exclusions are outside the agent's searchable text corpus.
export class ExcludedContent extends Error {}

export function assertPublicText(text: string): void {
  if (/-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\b(?:gh[pousr]_|github_pat_|xox[baprs]-|sk-(?:proj-|live-)?)[A-Za-z0-9_-]{18,}|(?:mongodb(?:\+srv)?|postgres(?:ql)?|mysql|redis):\/\/[^\s/]+:[^\s/]+@|(?:password|passwd|api[_-]?key|client[_-]?secret|access[_-]?token|private[_-]?key)["']?\s*[:=]\s*["'][^"'\r\n]{6,}["']/i.test(text)) {
    throw new ExcludedContent('Potential credential content blocked by the agent file policy.')
  }
}

export function assertEditable(path: string): void {
  validatePath(path)
  if (/(?:^|\/)(?:\.gitignore|\.krawlupignore|\.gitattributes|\.gitmodules|\.github|\.husky|\.gitlab-ci\.yml)(?:$|\/)/i.test(path)) {
    throw new Error('Agent edits to security, workflow and ignore rules are disabled.')
  }
}
