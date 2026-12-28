import re,sys
txt=open(sys.argv[1]).read()
states=re.split(r'\nState (\d+): ', txt)
if len(states)<3: sys.exit()
keys=['ver','persisted','disp','hasData','cursor','curEp','epoch','nextId','cst','sub','fetch','squeue','wire','ring','wm']
for i in range(1,len(states),2):
    n=states[i]; body=states[i+1]
    head=body.split('\n',1)[0]
    act=re.sub(r' line.*','',head).strip('<> ')
    vals={}
    for m in re.finditer(r'^/\\ (\w+) = (.*?)(?=^/\\ |\Z)',body,re.S|re.M):
        vals[m.group(1)]=' '.join(m.group(2).split())
    def short(v):
        def rec(m):
            b=m.group(0); f=dict(re.findall(r'(\w+) \|-> ("?[\w-]+"?)',b))
            t=f.get('t','').strip('"')
            if t=='ev': return f"ev{f['id']}({f['j']}=v{f['v']},e{f['ep']}{',bf' if f['bf']=='TRUE' else ''})"
            if t=='gap': return f"gap{f['from']}-{f['to']}"
            if t=='resync': return 'resync'
            return b
        return re.sub(r'\[[^\[\]]*\bt \|-> "[a-z]+"[^\[\]]*\]',rec,v)
    if 'Stuttering' in head or 'Back to state' in head:
        print(f"{n}: {head.strip()}"); continue
    print(f"{n}: {act}")
    print("    "+" ".join(f"{k}={short(vals[k])}" for k in keys if k in vals))
