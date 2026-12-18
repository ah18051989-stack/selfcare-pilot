#!/bin/bash
# Audit one page at mobile width through the cloud browser.
# usage: audit_page.sh LEASE TAB URL
L="$1"; T="$2"; U="$3"
tools cloud_browser navigate --lease-id=$L --tab-id=$T --url "$U" --json >/dev/null 2>&1
sleep 1
tools cloud_browser execute-js --lease-id=$L --tab-id=$T --script "const de=document.documentElement; const inWrap=el=>!!el.closest('.table-wrap'); const wide=[...document.querySelectorAll('body *')].filter(el=>{ if(inWrap(el)) return false; const r=el.getBoundingClientRect(); return r.width>0 && r.right>window.innerWidth+1 && getComputedStyle(el).position!=='fixed'; }).slice(0,3).map(el=>el.tagName+'.'+String(el.className||'').slice(0,28)); return {path: location.pathname+location.search, sw: de.scrollWidth, iw: window.innerWidth, overflow: de.scrollWidth>window.innerWidth, tables: document.querySelectorAll('table').length, unwrapped: [...document.querySelectorAll('table')].filter(t=>!t.closest('.table-wrap')).length, wide};" --json 2>&1 | python3 -c "
import json,sys
try:
    d=json.load(sys.stdin)
    s=d.get('structured') or json.loads(d.get('content','{}'))
    flag='OVERFLOW' if s.get('overflow') else 'ok'
    print(f\"{flag:9} sw={s.get('sw')} iw={s.get('iw')} tables={s.get('tables')} unwrapped={s.get('unwrapped')} {s.get('path')}\")
    if s.get('wide'): print('           wide:', s['wide'])
except Exception as e:
    print('ERR', e)
"
