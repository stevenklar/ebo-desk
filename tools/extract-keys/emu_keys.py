"""Emulate SignatureHelper.loadSignatureResources from libeboSignature.so (armv7) and
print the strings it writes into Java fields. Usage: python -I emu_keys.py <path-to-so>"""
import struct
import sys

from elftools.elf.elffile import ELFFile
from unicorn import Uc, UC_ARCH_ARM, UC_MODE_ARM, UC_HOOK_CODE, UC_HOOK_MEM_UNMAPPED
from unicorn.arm_const import *

SO = sys.argv[1]
BASE = 0x40000000
STUB = 0x20000000
JNI = 0x21000000
HEAP = 0x30000000
STACK = 0x7F000000
RET_MAGIC = 0x22000000

data = open(SO, "rb").read()
elf = ELFFile(open(SO, "rb"))
mu = Uc(UC_ARCH_ARM, UC_MODE_ARM)
mu.reg_write(UC_ARM_REG_C1_C0_2, mu.reg_read(UC_ARM_REG_C1_C0_2) | (0xF << 20))
mu.reg_write(UC_ARM_REG_FPEXC, 0x40000000)

hi = max(s["p_vaddr"] + s["p_memsz"] for s in elf.iter_segments() if s["p_type"] == "PT_LOAD")
mu.mem_map(BASE, (hi + 0xFFFF) & ~0xFFF)
for s in elf.iter_segments():
    if s["p_type"] == "PT_LOAD":
        mu.mem_write(BASE + s["p_vaddr"], data[s["p_offset"]:s["p_offset"] + s["p_filesz"]])

for a, size in ((STUB, 0x10000), (JNI, 0x10000), (HEAP, 0x1000000), (STACK - 0x100000, 0x100000), (RET_MAGIC, 0x1000)):
    mu.mem_map(a, size)
mu.mem_write(STUB, b"\x1e\xff\x2f\xe1" * (0x10000 // 4))   # bx lr
mu.mem_write(JNI, b"\x1e\xff\x2f\xe1" * (0x10000 // 4))

# ---- relocations ----
dynsym = elf.get_section_by_name(".dynsym")
syms = list(dynsym.iter_symbols())
imports = {}  # stub addr -> name
def stub_for(name):
    for a, n in imports.items():
        if n == name:
            return a
    a = STUB + 4 * (len(imports) + 1)
    imports[a] = name
    return a

def rd(a):
    return struct.unpack("<I", mu.mem_read(a, 4))[0]
def wr(a, v):
    mu.mem_write(a, struct.pack("<I", v & 0xFFFFFFFF))

for secname in (".rel.dyn", ".rel.plt"):
    sec = elf.get_section_by_name(secname)
    for r in sec.iter_relocations():
        t, off, si = r["r_info_type"], r["r_offset"], r["r_info_sym"]
        addr = BASE + off
        if t == 23:  # RELATIVE
            wr(addr, rd(addr) + BASE)
        elif t in (21, 22, 2):  # GLOB_DAT, JUMP_SLOT, ABS32
            s = syms[si]
            if s["st_shndx"] == "SHN_UNDEF":
                v = stub_for(s.name)
            else:
                v = BASE + s["st_value"]
            wr(addr, v + (rd(addr) if t == 2 else 0))
        else:
            print("unhandled reloc", t, hex(off))

# ---- heap ----
heap_ptr = [HEAP + 0x10]
def malloc(n):
    p = heap_ptr[0]
    heap_ptr[0] += (n + 15) & ~15
    return p

def cstr(a, maxlen=4096):
    b = bytes(mu.mem_read(a, maxlen))
    return b.split(b"\0", 1)[0]

# ---- JNI ----
ENV = JNI + 0x8000
TABLE = JNI + 0x9000
wr(ENV, TABLE)
for i in range(300):
    wr(TABLE + 4 * i, JNI + 4 * i)
handles = {}
next_h = [0x1000]
def new_handle(val):
    h = next_h[0]; next_h[0] += 4
    handles[h] = val
    return h
results = []

def stack_arg(n):  # n-th stack arg (0-based) after r0-r3
    return rd(mu.reg_read(UC_ARM_REG_SP) + 4 * n)

def jni_call(idx):
    r = [mu.reg_read(x) for x in (UC_ARM_REG_R0, UC_ARM_REG_R1, UC_ARM_REG_R2, UC_ARM_REG_R3)]
    if idx == 6:
        name = cstr(r[1]).decode(); print("  FindClass", name); return new_handle(("class", name))
    if idx in (94, 144):
        n, sg = cstr(r[2]).decode(), cstr(r[3]).decode()
        print("  Get%sFieldID" % ("Static" if idx == 144 else ""), n, sg)
        return new_handle(("field", n))
    if idx in (33, 113):
        print("  GetMethodID", cstr(r[2]), cstr(r[3])); return new_handle(("method", cstr(r[2]).decode()))
    if idx == 167:
        s = cstr(r[1]); print("  NewStringUTF", s); return new_handle(("str", s))
    if idx in (104, 154):
        f = handles.get(r[2]); v = handles.get(r[3])
        print("  Set%sObjectField" % ("Static" if idx == 154 else ""), f, "=", v)
        results.append((f, v)); return 0
    if idx == 31:
        return new_handle(("class", "objclass"))
    if idx == 169:
        v = handles.get(r[1], ("str", b""))[1]
        p = malloc(len(v) + 1); mu.mem_write(p, v + b"\0"); return p
    if idx in (23, 22, 170, 17, 16):
        return 0
    if idx in (228, 15):
        return 0
    if idx == 21:
        return r[1]
    print("  JNI idx", idx, "args", [hex(x) for x in r], "(returning 0)")
    return 0

def libc(name):
    r = [mu.reg_read(x) for x in (UC_ARM_REG_R0, UC_ARM_REG_R1, UC_ARM_REG_R2, UC_ARM_REG_R3)]
    if name == "malloc": return malloc(r[0])
    if name == "posix_memalign": wr(r[0], malloc(r[2])); return 0
    if name == "realloc":
        p = malloc(r[1])
        if r[0]: mu.mem_write(p, bytes(mu.mem_read(r[0], r[1])))
        return p
    if name == "free": return 0
    if name == "strlen": return len(cstr(r[0], 1 << 16))
    if name in ("memcpy", "memmove"):
        mu.mem_write(r[0], bytes(mu.mem_read(r[1], r[2])) if r[2] else b""); return r[0]
    if name == "memset":
        if r[2]: mu.mem_write(r[0], bytes([r[1] & 0xFF]) * r[2])
        return r[0]
    if name == "memcmp":
        a, b = bytes(mu.mem_read(r[0], r[2])), bytes(mu.mem_read(r[1], r[2]))
        return 0 if a == b else (1 if a > b else 0xFFFFFFFF)
    if name == "strcmp":
        a, b = cstr(r[0]), cstr(r[1]); return 0 if a == b else (1 if a > b else 0xFFFFFFFF)
    if name == "memchr":
        b = bytes(mu.mem_read(r[0], r[2])); i = b.find(bytes([r[1] & 0xFF])); return 0 if i < 0 else r[0] + i
    if name in ("pthread_mutex_lock", "pthread_mutex_unlock", "pthread_once", "pthread_key_create",
                "pthread_setspecific", "__cxa_atexit", "__register_atfork", "__cxa_finalize"):
        return 0
    if name == "pthread_getspecific": return 0
    if name == "abort":
        print("abort() called"); mu.emu_stop(); return 0
    print("  libc", name, "unhandled (0)")
    return 0

def hook(uc, addr, size, _):
    if STUB <= addr < STUB + 0x10000:
        name = imports.get(addr & ~1, "?")
        ret = libc(name)
    elif JNI <= addr < JNI + 0x8000:
        ret = jni_call((addr - JNI) // 4)
    elif RET_MAGIC <= addr < RET_MAGIC + 0x1000:
        uc.emu_stop(); return
    else:
        return
    uc.reg_write(UC_ARM_REG_R0, ret & 0xFFFFFFFF)
    uc.reg_write(UC_ARM_REG_PC, uc.reg_read(UC_ARM_REG_LR))

mu.hook_add(UC_HOOK_CODE, hook, begin=STUB, end=RET_MAGIC + 0x1000)

def bad(uc, access, addr, size, value, _):
    print("unmapped access at", hex(addr), "pc", hex(uc.reg_read(UC_ARM_REG_PC)))
    return False
mu.hook_add(UC_HOOK_MEM_UNMAPPED, bad)

def call(fn, *args):
    for reg, v in zip((UC_ARM_REG_R0, UC_ARM_REG_R1, UC_ARM_REG_R2, UC_ARM_REG_R3), args):
        mu.reg_write(reg, v)
    mu.reg_write(UC_ARM_REG_SP, STACK - 0x1000)
    mu.reg_write(UC_ARM_REG_LR, RET_MAGIC)
    try:
        mu.emu_start(fn, RET_MAGIC, count=50_000_000)
    except Exception as e:
        pc = mu.reg_read(UC_ARM_REG_PC)
        print("EMU ERROR", e, "pc", hex(pc), "off", hex(pc - BASE), bytes(mu.mem_read(pc, 4)).hex())

# init_array
for sec in elf.iter_sections():
    if sec.name == ".init_array":
        for i in range(sec["sh_size"] // 4):
            fn = rd(BASE + sec["sh_addr"] + 4 * i)
            if fn not in (0, 0xFFFFFFFF) and fn >= BASE:
                print("init_array", hex(fn - BASE)); call(fn)

for s in syms:
    if s.name == "Java_com_enabot_lib_signature_SignatureHelper_loadSignatureResources":
        print("calling loadSignatureResources")
        call(BASE + s["st_value"], ENV, new_handle(("class", "SignatureHelper")), int(sys.argv[2]), int(sys.argv[3]))

print("\n=== fields written ===")
for f, v in results:
    print(f, "->", v)
