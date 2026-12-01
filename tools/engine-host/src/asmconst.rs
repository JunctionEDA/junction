//! EM_ASM blocks: Emscripten keeps their JavaScript in the module's .js file, keyed by an address the module passes
//! to emscripten_asm_const_*.  The addresses change with every build, so the host reads the table from the .js file
//! that ships beside the module and recognises the few blocks the engine reaches by what they call.  Everything
//! else in that table is the browser's window and DOM code, which the engine never runs; it answers 0.

use std::collections::HashMap;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Asm {
    ConfigEntryLength,
    ConfigEntry,
    SetConfigEntry,
    HasConfigEntry,
    HasConfigGroup,
    RemoveConfigEntry,
    RemoveConfigGroup,
    RenameConfigGroup,
    ClearConfig,
    ConfigEntryCount,
    ConfigGroupCount,
    SecretGet,
    SecretSet,
    SecretDelete,
    ConsoleLog,
    Other,
}

/// The ASM_CONSTS table of an Emscripten .js file: address → what the block does.
pub fn parse(js: &str) -> HashMap<u32, Asm> {
    let mut out = HashMap::new();
    let Some(start) = js.find("var ASM_CONSTS={") else { return out };
    let body = &js[start + "var ASM_CONSTS=".len()..];
    // walk the object literal, splitting at top-level commas
    let bytes = body.as_bytes();
    let (mut depth, mut i, mut entry_start) = (0i32, 0usize, 1usize);
    let (mut in_str, mut quote) = (false, 0u8);
    let mut entries = Vec::new();
    while i < bytes.len() {
        let c = bytes[i];
        if in_str {
            if c == b'\\' {
                i += 2;
                continue;
            }
            if c == quote {
                in_str = false;
            }
        } else {
            match c {
                b'"' | b'\'' | b'`' => {
                    in_str = true;
                    quote = c;
                }
                b'{' | b'(' | b'[' => depth += 1,
                b'}' | b')' | b']' => {
                    depth -= 1;
                    if depth == 0 {
                        entries.push(&body[entry_start..i]);
                        break;
                    }
                }
                b',' if depth == 1 => {
                    entries.push(&body[entry_start..i]);
                    entry_start = i + 1;
                }
                _ => {}
            }
        }
        i += 1;
    }
    for e in entries {
        let Some((code, f)) = e.split_once(':') else { continue };
        let Ok(code) = code.trim().parse::<u32>() else { continue };
        out.insert(code, classify(f));
    }
    out
}

fn classify(f: &str) -> Asm {
    let has = |s: &str| f.contains(s);
    if has("kicad_secret_") {
        if has("setItem") {
            return Asm::SecretSet;
        }
        if has("removeItem") {
            return Asm::SecretDelete;
        }
        return Asm::SecretGet;
    }
    if has("getConfigEntryLength(") {
        Asm::ConfigEntryLength
    } else if has("getConfigEntry(") {
        Asm::ConfigEntry
    } else if has("setConfigEntry(") {
        Asm::SetConfigEntry
    } else if has("hasConfigEntry(") {
        Asm::HasConfigEntry
    } else if has("hasConfigGroup(") {
        Asm::HasConfigGroup
    } else if has("removeConfigEntry(") {
        Asm::RemoveConfigEntry
    } else if has("removeConfigGroup(") {
        Asm::RemoveConfigGroup
    } else if has("renameConfigGroup(") {
        Asm::RenameConfigGroup
    } else if has("clearConfig(") {
        Asm::ClearConfig
    } else if has("getConfigEntryCount(") {
        Asm::ConfigEntryCount
    } else if has("getConfigGroupCount(") {
        Asm::ConfigGroupCount
    } else if has("console.error(") && has("console.warn(") {
        Asm::ConsoleLog
    } else {
        Asm::Other
    }
}

/// wxConfig's store in the browser is localStorage, one flat list of "group/key" names; the host keeps the same
/// in memory, empty at every start (as a fresh Node process has it).
#[derive(Default)]
pub struct Config {
    keys: Vec<String>,
    values: HashMap<String, String>,
}

impl Config {
    pub fn get(&self, k: &str) -> Option<&String> {
        self.values.get(k)
    }
    pub fn set(&mut self, k: &str, v: &str) {
        if !self.values.contains_key(k) {
            self.keys.push(k.to_string());
        }
        self.values.insert(k.to_string(), v.to_string());
    }
    pub fn remove(&mut self, k: &str) -> bool {
        self.keys.retain(|x| x != k);
        self.values.remove(k).is_some()
    }
    pub fn has_group(&self, prefix: &str) -> bool {
        self.keys.iter().any(|k| k.starts_with(prefix))
    }
    pub fn remove_group(&mut self, prefix: &str) -> bool {
        let gone: Vec<String> = self.keys.iter().filter(|k| k.starts_with(prefix)).cloned().collect();
        for k in &gone {
            self.remove(k);
        }
        !gone.is_empty()
    }
    pub fn rename_group(&mut self, old: &str, new: &str) -> bool {
        if self.keys.iter().any(|k| k.starts_with(new)) {
            return false;
        }
        let moving: Vec<String> = self.keys.iter().filter(|k| k.starts_with(old)).cloned().collect();
        for k in &moving {
            let v = self.values[k].clone();
            self.remove(k);
            self.set(&format!("{new}{}", &k[old.len()..]), &v);
        }
        !moving.is_empty()
    }
    pub fn clear(&mut self) {
        self.keys.clear();
        self.values.clear();
    }
    pub fn entry_count(&self, prefix: &str, recurse: bool) -> i32 {
        self.keys.iter().filter(|k| k.starts_with(prefix) && (recurse || !k[prefix.len()..].contains('/'))).count() as i32
    }
    pub fn group_count(&self, prefix: &str) -> i32 {
        let mut groups: Vec<&str> = Vec::new();
        for k in &self.keys {
            if let Some(rest) = k.strip_prefix(prefix) {
                if let Some(end) = rest.find('/') {
                    if !groups.contains(&&rest[..end]) {
                        groups.push(&rest[..end]);
                    }
                }
            }
        }
        groups.len() as i32
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reads_the_table() {
        let js = r#"var x=1;var ASM_CONSTS={100:($0)=>{try{var service=UTF8ToString($0);localStorage.getItem("kicad_secret_"+service)}catch(e){}},200:$0=>getConfigEntryLength(UTF8ToString($0)),300:($0,$1)=>{var method=UTF8ToString($0);if(method==="error"){console.error(1)}else if(method==="warn"){console.warn(2)}},400:()=>{document.title="a,b"}};function f(){}"#;
        let t = parse(js);
        assert_eq!(t[&100], Asm::SecretGet);
        assert_eq!(t[&200], Asm::ConfigEntryLength);
        assert_eq!(t[&300], Asm::ConsoleLog);
        assert_eq!(t[&400], Asm::Other);
        assert_eq!(t.len(), 4);
    }
}
