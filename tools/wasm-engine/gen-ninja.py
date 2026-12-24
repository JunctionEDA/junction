#!/usr/bin/env python3
"""Turns the native compile_commands.json into an Emscripten ninja build.
Usage: gen-ninja.py <out.ninja> [phase]
Each KiCad translation unit keeps its own defines and KiCad include paths; host
(GTK wx, /usr/include) paths are replaced by the wasm wx port and a header sysroot."""
import json, shlex, sys, re, os
ROOT=os.environ.get('JX_WASM_ROOT',os.path.expanduser('~/wasm-scratch'))
SRC=os.environ.get('JX_SRC',os.path.abspath(os.path.join(os.path.dirname(__file__),'..','..')))
# JX_THREADS=1 builds with pthreads (needs a cross-origin isolated page); the default has none and runs in any worker
MT=os.environ.get('JX_THREADS')=='1'
NAT=ROOT+'/build/native'
NATR=os.path.realpath(NAT)   # build/native may be a link to the native tree
OBJ=ROOT+('/build/wasm-mt/obj' if MT else '/build/wasm/obj')
TARGETS={'core','kimath','sexpr','kicommon','common','pcbcommon','connectivity','pnsrouter',
 'pcbnew_kiface_objects','kiapi','clipper2','fmt','tinyspline_lib','delaunator',
 'nlohmann_json_schema_validator','netlist_reader_obj','gal','nanosvg','potrace','markdown_lib','ipc2581','odbpp','pcad2kicadpcb','cadstar2pcbnew','easyeda','easyedapro','fabmaster','pads2pcbnew','pads_common','autotrax2pcbnew','diptrace2pcbnew','easypc2pcbnew','sprint_layout2pcbnew','target30012pcbnew','altium2pcbnew','allegro2pcbnew',
 # the schematic engine (link-sch.sh)
 'eeschema_kiface_objects','pcm','libwmf_orcad','emf2svg'}
WXI=['-I'+ROOT+'/build/wx/lib/wx/include/emscripten-wasm-unicode-static-3.2','-I'+ROOT+'/wxwidgets/include']
SYSI={'/usr/include/cairo':'cairo','/usr/include/pixman-1':'pixman-1','/usr/include/freetype2':'freetype2',
      '/usr/include/harfbuzz':'harfbuzz','/usr/include/poppler/glib':'poppler/glib','/usr/include/poppler':'poppler'}
# a macOS native tree names the same headers under Homebrew's prefix
for _p in ('/opt/homebrew/include','/usr/local/include'):
    for _k,_v in list(SYSI.items()):
        if _k.startswith('/usr/include/'): SYSI[_p+_k[len('/usr/include'):]]=_v
DROPD=('__WXGTK__','WXUSINGDLL','KICAD_WAYLAND','RHI_HAS_VULKAN','BOOST_ATOMIC_DYN_LINK','BOOST_CHRONO_DYN_LINK',
       'BOOST_LOCALE_DYN_LINK','BOOST_THREAD_DYN_LINK','KICAD_UPDATE_CHECK','KICAD_NATIVE_MODEL_PREVIEW',
       # what a macOS native tree adds
       '__WXMAC__','__WXOSX__','__WXOSX_COCOA__','RHI_HAS_METAL','DARWIN','GL_SILENCE_DEPRECATION',
       'BOOST_CHARCONV_DYN_LINK','BOOST_CONTAINER_DYN_LINK','BOOST_DATE_TIME_DYN_LINK')
EH='-fwasm-exceptions -sSUPPORT_LONGJMP=wasm -sWASM_LEGACY_EXCEPTIONS=1'
TH='-pthread -matomics -mbulk-memory' if MT else '-mbulk-memory -DKICAD_SINGLE_THREAD_POOL'
BASE=f'-O2 {EH} {TH} -D__WXWASM__ -D_FILE_OFFSET_BITS=64 -DNDEBUG -DKICAD_USE_FONTCONFIG=0 -fvisibility=hidden -fvisibility-inlines-hidden -w ' \
     f'-include {ROOT}/pcbjam/wasm/stubs/char_traits_uint16_workaround.h -I{ROOT}/shim -I{ROOT}/sysroot/include -I{ROOT}/pcbjam/wasm/stubs'
cc=json.load(open(NAT+'/compile_commands.json'))
out=[]; n=0
out.append('rule cxx\n  command = em++ $flags -MD -MF $out.d -c $in -o $out\n  depfile = $out.d\n  deps = gcc\n  description = CXX $out\n')
out.append('rule cc\n  command = emcc $flags -MD -MF $out.d -c $in -o $out\n  depfile = $out.d\n  deps = gcc\n  description = CC $out\n')
objs=[]
for e in cc:
    a=shlex.split(e['command'])
    o=a[a.index('-o')+1]
    m=re.match(r'(.*?)CMakeFiles/([^/]+)\.dir/(.*)',o)
    tgt=m.group(2)
    if tgt not in TARGETS: continue
    f=e['file']
    if not os.path.exists(f) or f.endswith('.mm'): continue
    fl=[]; i=1
    while i<len(a):
        x=a[i]
        if x in('-o','-c'): i+= 2 if x=='-o' else 1; continue
        if x==f: i+=1; continue
        if x in('-isystem','-imacros','-include'):
            v=a[i+1]; i+=2
            if x=='-isystem':
                if v in SYSI: fl.append('-I'+ROOT+'/sysroot/include/'+SYSI[v])
                elif v.startswith(SRC) or v.startswith(NAT) or v.startswith(NATR): fl.append('-I'+v)
            else: fl+= [x,v]
            continue
        if x.startswith('-I'):
            v=x[2:]
            if v.startswith(SRC) or v.startswith(NAT) or v.startswith(NATR): fl.append(x)
        elif x.startswith('-D'):
            if x[2:].split('=')[0] not in DROPD: fl.append(shlex.quote(x))
        elif x.startswith('-std='): fl.append(x)
        i+=1
    c = f.endswith('.c')
    flags=' '.join(fl)+' '+BASE.replace(f'-include {ROOT}/pcbjam/wasm/stubs/char_traits_uint16_workaround.h','') if c else ' '.join(fl)+' '+BASE+' '+' '.join(WXI)
    # the image code of the OrCAD and Altium schematic importers reads PNG and JPEG with wx's own copies of the libraries
    if tgt in('libwmf_orcad','emf2svg'): flags+=f' -I{ROOT}/wxwidgets/src/png -I{ROOT}/wxwidgets/src/jpeg -I{ROOT}/build/wx/lib/wx/include/emscripten-wasm-unicode-static-3.2'
    ob=f'{OBJ}/{tgt}/{m.group(3)}'
    out.append(f'build {ob}: {"cc" if c else "cxx"} {f}\n  flags = {flags}\n')
    objs.append((tgt,f,ob)); n+=1
open(sys.argv[1],'w').write('\n'.join(out))
json.dump(objs,open(sys.argv[1]+'.objs.json','w'))
print(n,'TUs')
