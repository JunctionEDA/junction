//! KICAD_FORMAT::Prettify (common/io/kicad/kicad_io_utils.cpp), NORMAL mode: the pass every KiCad
//! writer runs over its compact s-expression output. Editors send their snapshots compact (one
//! line), so a file that leaves the server as a file (a GitHub push) goes through this first and
//! reads exactly like one KiCad saved. Same port as web/domains/pcb/canvas/prettify.ts.

/// A compact KiCad s-expression file (no line breaks inside), laid out the way KiCad saves it.
/// Anything else (already laid out, not a KiCad s-expression file) comes back unchanged.
pub fn kicad_file(path: &str, content: Vec<u8>) -> Vec<u8> {
    const SEXPR: [&str; 4] = [".kicad_sch", ".kicad_pcb", ".kicad_sym", ".kicad_mod"];
    let compact = content.first() == Some(&b'(') && !content[..content.len().saturating_sub(1)].contains(&b'\n');
    if !compact || !SEXPR.iter().any(|e| path.ends_with(e)) {
        return content;
    }
    match String::from_utf8(content) {
        Ok(s) => prettify(&s).into_bytes(),
        Err(e) => e.into_bytes(),
    }
}

pub fn prettify(src: &str) -> String {
    const XY_LIMIT: usize = 99;
    const WRAP: usize = 72;
    let s = src.as_bytes();
    let n = s.len();
    let mut out: Vec<u8> = Vec::with_capacity(n + n / 4);
    let (mut depth, mut column, mut backslashes) = (0usize, 0usize, 0usize);
    let (mut last, mut in_quote, mut spaced, mut multi, mut in_xy) = (0u8, false, false, false, false);
    let ws = |c: u8| c == b' ' || c == b'\t' || c == b'\n' || c == b'\r';
    let indent = |out: &mut Vec<u8>, d: usize| out.extend(std::iter::repeat_n(b'\t', d));
    let mut i = 0;
    while i < n {
        let c = s[i];
        if depth == 0 && c == b'#' && (out.is_empty() || out.last() == Some(&b'\n')) {
            let end = s[i..].iter().position(|&b| b == b'\n').map_or(n, |p| i + p);
            out.extend_from_slice(&s[i..end]);
            out.push(b'\n');
            i = end + 1;
            continue;
        }
        let next = s[i..].iter().copied().find(|&b| !ws(b)).unwrap_or(0);
        if ws(c) && !in_quote {
            if !spaced && depth > 0 && last != b'(' && next != b')' && next != b'(' {
                if in_xy || column < WRAP {
                    out.push(b' ');
                    column += 1;
                } else {
                    out.push(b'\n');
                    indent(&mut out, depth);
                    column = depth;
                    multi = true;
                }
                spaced = true;
            }
        } else {
            spaced = false;
            if c == b'(' && !in_quote {
                let is_xy = s.get(i + 1..i + 4) == Some(b"xy ");
                if out.is_empty() || out.last() == Some(&b'\n') {
                    out.push(b'(');
                    column += 1;
                } else if in_xy && is_xy && column < XY_LIMIT {
                    out.extend_from_slice(b" (");
                    column += 2;
                } else {
                    out.push(b'\n');
                    indent(&mut out, depth);
                    out.push(b'(');
                    column = depth + 1;
                }
                in_xy = is_xy;
                depth += 1;
            } else if c == b')' && !in_quote {
                depth = depth.saturating_sub(1);
                if last == b')' || multi {
                    out.push(b'\n');
                    indent(&mut out, depth);
                    out.push(b')');
                    column = depth + 1;
                    multi = false;
                } else {
                    out.push(b')');
                    column += 1;
                }
            } else {
                // \" is an escaped quote, \\" a backslash and then the closing quote
                if c == b'\\' {
                    backslashes += 1;
                } else {
                    if c == b'"' && backslashes % 2 == 0 {
                        in_quote = !in_quote;
                    }
                    backslashes = 0;
                }
                out.push(c);
                column += 1;
            }
            last = c;
        }
        i += 1;
    }
    out.push(b'\n');
    // Only whole UTF-8 sequences were copied, in order; never hand back less than came in.
    String::from_utf8(out).unwrap_or_else(|_| src.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lays_out_like_kicad() {
        let got = prettify(r#"(kicad_sch (version 1) (lib_symbols) (symbol (at 1 2 0) (property "V" "a (b) \"c\"" (at 0 0 0))) (polyline (pts (xy 0 0) (xy 1 1))))"#);
        let want = "(kicad_sch\n\t(version 1)\n\t(lib_symbols)\n\t(symbol\n\t\t(at 1 2 0)\n\t\t(property \"V\" \"a (b) \\\"c\\\"\"\n\t\t\t(at 0 0 0)\n\t\t)\n\t)\n\t(polyline\n\t\t(pts\n\t\t\t(xy 0 0) (xy 1 1)\n\t\t)\n\t)\n)\n";
        assert_eq!(got, want);
    }

    #[test]
    fn only_compact_kicad_files_change() {
        let laid_out = b"(kicad_pcb\n\t(version 1)\n)\n".to_vec();
        assert_eq!(kicad_file("a.kicad_pcb", laid_out.clone()), laid_out);
        assert_eq!(kicad_file("a.kicad_pro", b"{\"a\":1}".to_vec()), b"{\"a\":1}".to_vec());
        assert_eq!(kicad_file("a.kicad_pcb", b"(kicad_pcb (version 1))".to_vec()), b"(kicad_pcb\n\t(version 1)\n)\n".to_vec());
    }
}
