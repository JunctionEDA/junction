//! Library entry point added by Junction: check one footprint's (model …) entry against its STEP model.
//!
//! The CLI in this crate reads footprints and models from disk; Junction holds both in memory (a converted
//! vendor footprint and the STEP file it serves for it), so this takes the footprint text and the STEP bytes.
//!
//! Besides the solver's answer it reports, for the stored entry and for the solved one, how the model sits on the
//! footprint (`Seat`): which pads have the model's lowest surfaces or pins on them, and which drilled holes have a
//! pin in them.  That is measured the same simple way for both, apart from the solver's own score, so a caller can
//! see that a correction is better before it makes it.

use std::path::Path;

use anyhow::{Result, anyhow};
use serde::Serialize;

use crate::footprint::{self, FootprintData, PadShape};
use crate::mesh::{self, MeshData};
use crate::pose::{EulerPose, classify_rotation};
use crate::raster::{self, RESOLUTION_MM};
use crate::solver;

/// The difference allowed, on each side of the placed model's bounding box, before the stored and the solved
/// placement count as different (the CLI's loose offset tolerance).
pub const TOLERANCE_MM: f64 = 0.20;

/// How far above the model's lowest point (no holes) or around the board surface (holes) a surface counts as a
/// contact: lead feet, terminations.
const CONTACT_MM: f64 = 0.15;
/// A model surface this far below the board surface is a pin through the board.
const PIN_DEPTH_MM: f64 = 0.25;
/// Pads and holes are grown by this much before a contact is looked for on them.
const GROW_MM: f64 = 0.10;

/// How a model sits on its footprint under one (rotate, offset).
#[derive(Debug, Clone, Copy, Serialize, PartialEq)]
pub struct Seat {
    /// Copper pads, and how many have a contact or a pin of the model on them.
    pub pads: usize,
    pub pads_touched: usize,
    /// Drilled holes that carry a pin (plated, connected; all drills when none is), and how many have one.
    pub holes: usize,
    pub holes_filled: usize,
    /// The share of the model's pin area (what reaches below the board surface) that is inside a drilled hole;
    /// 1 when the footprint has no holes.
    pub pins_in_holes: f64,
    /// Height of the model's lowest point over the board surface, in mm.
    pub z_bottom: f64,
}

impl Seat {
    pub fn pads_share(&self) -> f64 {
        if self.pads == 0 { 1.0 } else { self.pads_touched as f64 / self.pads as f64 }
    }
    pub fn holes_share(&self) -> f64 {
        if self.holes == 0 { 1.0 } else { self.holes_filled as f64 / self.holes as f64 }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct Fit {
    /// "smd", "tht", "mixed" or "other".
    pub kind: &'static str,
    /// The (rotate (xyz …)) and (offset (xyz …)) the footprint has now.
    pub stored_rotate: [i32; 3],
    pub stored_offset: [f64; 3],
    /// What the solver infers from the model's geometry and the pads and holes.
    pub rotate: [i32; 3],
    pub offset: [f64; 3],
    pub score: f64,
    /// "exact", "z_rotation" (the same shape turned about Z) or "mismatch".
    pub rotation_match: &'static str,
    /// Largest difference between the bounding boxes of the model as the stored entry places it and as the solved
    /// one does, in mm.  Unlike the two offsets it compares where the model ends up, so it is right also when the
    /// two turns differ and the file's origin is not at the model's centre.
    pub box_error_mm: f64,
    /// True when the two placements differ by more than TOLERANCE_MM.
    pub flagged: bool,
    pub stored_seat: Seat,
    pub solved_seat: Seat,
}

/// Solve the pose of `step` (the model's bytes; None reads the model embedded in the footprint) for the footprint
/// `text` and compare it with the footprint's own entry.  The footprint is read as a library footprint: pad
/// positions and angles relative to the footprint, front side.
pub fn check(text: &str, step: Option<&[u8]>) -> Result<Fit> {
    let mut fp = footprint::parse_content(text, Path::new("footprint.kicad_mod"))?;
    let model = fp.model.as_mut().ok_or_else(|| anyhow!("the footprint has no STEP (model …) entry"))?;
    if let Some(bytes) = step {
        model.embedded_step = Some(bytes.to_vec());
    }
    let stored = fp.require_model()?.clone();
    let bytes = stored.embedded_step.as_deref().ok_or_else(|| anyhow!("no STEP bytes for the model"))?;
    let mesh = mesh::tessellate(bytes)?;
    let best = solver::solve_best_mesh(&fp, &mesh)?;
    let offset = [round3(best.translation[0]), round3(-best.translation[1]), round3(best.z_offset)];
    let m = classify_rotation(best.pose, stored.rotate);

    let stored_place = Placement::new(&mesh, stored.rotate, stored.offset).ok_or_else(|| anyhow!("the model has no surface"))?;
    let solved_place = Placement::new(&mesh, best.pose, offset).ok_or_else(|| anyhow!("the model has no surface"))?;
    let (a, b) = (stored_place.bbox(), solved_place.bbox());
    let mut err = 0.0f64;
    for i in 0..6 {
        err = err.max((a[i] - b[i]).abs());
    }
    Ok(Fit {
        kind: match fp.footprint_kind() {
            footprint::FootprintKind::SmdOnly => "smd",
            footprint::FootprintKind::ThtOnly => "tht",
            footprint::FootprintKind::Mixed => "mixed",
            footprint::FootprintKind::Other => "other",
        },
        stored_rotate: [stored.rotate.x, stored.rotate.y, stored.rotate.z],
        stored_offset: stored.offset,
        rotate: [best.pose.x, best.pose.y, best.pose.z],
        offset,
        score: best.score,
        rotation_match: match m {
            crate::pose::RotationMatch::Exact => "exact",
            crate::pose::RotationMatch::ZRotation => "z_rotation",
            crate::pose::RotationMatch::Mismatch => "mismatch",
        },
        box_error_mm: round3(err),
        flagged: err > TOLERANCE_MM,
        stored_seat: stored_place.seat(&fp),
        solved_seat: solved_place.seat(&fp),
    })
}

/// `text` with the (rotate …) and (offset …) of its STEP (model …) entry replaced.
pub fn patch(text: &str, rotate: [i32; 3], offset: [f64; 3]) -> Result<String> {
    let fp = footprint::parse_content(text, Path::new("footprint.kicad_mod"))?;
    let model = fp.require_model()?;
    crate::patch::patch_model_transform(text, &model.path, EulerPose::new(rotate[0], rotate[1], rotate[2]), offset)
}

/// The model's underside as one (rotate, offset) places it: a height field over the footprint's own X/Y (Y down, as
/// pads are written), heights over the board surface.
struct Placement {
    raster: raster::PoseRaster,
    /// Added to the raster's x, y and z: (offset x, -offset y, offset z).
    shift: [f64; 3],
}

impl Placement {
    fn new(mesh: &MeshData, rotate: EulerPose, offset: [f64; 3]) -> Option<Self> {
        let raster = raster::rasterize_mesh_bottom(mesh, rotate, RESOLUTION_MM)?;
        Some(Self { raster, shift: [offset[0], -offset[1], offset[2]] })
    }

    /// [min x, min y, max x, max y, lowest z, 0]: the last slot keeps the array a fixed six for the comparison.
    fn bbox(&self) -> [f64; 6] {
        let b = self.raster.bounds;
        [b[0] + self.shift[0], b[1] + self.shift[1], b[2] + self.shift[0], b[3] + self.shift[1], self.raster.z_min + self.shift[2], 0.0]
    }

    fn seat(&self, fp: &FootprintData) -> Seat {
        let has_holes = !fp.physical_drills.is_empty();
        let pin_holes: &[PadShape] = if fp.connected_holes.is_empty() { &fp.physical_drills } else { &fp.connected_holes };
        let pads: Vec<raster::Polygon> = fp.pads.iter().map(|p| raster::pad_to_polygon(&grown(p))).collect();
        let drills: Vec<raster::Polygon> = fp.physical_drills.iter().map(|p| raster::pad_to_polygon(&grown(p))).collect();
        let holes: Vec<raster::Polygon> = pin_holes.iter().map(|p| raster::pad_to_polygon(&grown(p))).collect();
        let mut pad_hit = vec![false; pads.len()];
        let mut hole_hit = vec![false; holes.len()];
        let (mut pins, mut pins_inside) = (0usize, 0usize);

        let (h, w) = self.raster.bottom_z.dim();
        let res = self.raster.resolution_mm;
        let z_bottom = self.raster.z_min + self.shift[2];
        for r in 0..h {
            for c in 0..w {
                let z = self.raster.bottom_z[(r, c)];
                if !z.is_finite() {
                    continue;
                }
                let over = z + self.shift[2];
                // with holes: what goes below the board is a pin, what lies on it a contact;
                // without: the model's lowest surfaces are its contacts, whatever its height
                let pin = has_holes && over < -PIN_DEPTH_MM;
                let contact = if has_holes { over.abs() <= CONTACT_MM } else { z <= self.raster.z_min + CONTACT_MM };
                if !pin && !contact {
                    continue;
                }
                let x = self.raster.bounds[0] + (c as f64 + 0.5) * res + self.shift[0];
                let y = self.raster.bounds[1] + (r as f64 + 0.5) * res + self.shift[1];
                for (i, p) in pads.iter().enumerate() {
                    if !pad_hit[i] && inside(p, x, y) {
                        pad_hit[i] = true;
                    }
                }
                if pin {
                    pins += 1;
                    if drills.iter().any(|p| inside(p, x, y)) {
                        pins_inside += 1;
                    }
                    for (i, p) in holes.iter().enumerate() {
                        if !hole_hit[i] && inside(p, x, y) {
                            hole_hit[i] = true;
                        }
                    }
                }
            }
        }
        Seat {
            pads: pads.len(),
            pads_touched: pad_hit.iter().filter(|&&b| b).count(),
            holes: holes.len(),
            holes_filled: hole_hit.iter().filter(|&&b| b).count(),
            pins_in_holes: if !has_holes {
                1.0
            } else if pins == 0 {
                0.0
            } else {
                round3(pins_inside as f64 / pins as f64)
            },
            z_bottom: round3(z_bottom),
        }
    }
}

fn grown(p: &PadShape) -> PadShape {
    let mut g = p.clone();
    g.size = [p.size[0] + 2.0 * GROW_MM, p.size[1] + 2.0 * GROW_MM];
    g
}

fn inside(p: &raster::Polygon, x: f64, y: f64) -> bool {
    x >= p.bounds[0] && x <= p.bounds[2] && y >= p.bounds[1] && y <= p.bounds[3] && raster::point_inside_polygon(p, x, y)
}

fn round3(v: f64) -> f64 {
    let r = (v * 1000.0).round() / 1000.0;
    if r == 0.0 { 0.0 } else { r }
}

/// A top view of one placement for a person to look at: per cell of `res` mm, 0 nothing, 1 the model's shadow,
/// 2 a contact or pin (what `Seat` counts); and the pads' and drills' outlines, in the footprint's X/Y (Y down).
#[derive(Debug, Clone)]
pub struct Picture {
    pub x0: f64,
    pub y0: f64,
    pub res: f64,
    pub w: usize,
    pub h: usize,
    pub cells: Vec<u8>,
    pub pads: Vec<Vec<[f64; 2]>>,
    pub drills: Vec<Vec<[f64; 2]>>,
}

pub fn picture(text: &str, step: &[u8], rotate: [i32; 3], offset: [f64; 3]) -> Result<Picture> {
    let fp = footprint::parse_content(text, Path::new("footprint.kicad_mod"))?;
    let mesh = mesh::tessellate(step)?;
    let p = Placement::new(&mesh, EulerPose::new(rotate[0], rotate[1], rotate[2]), offset).ok_or_else(|| anyhow!("the model has no surface"))?;
    let has_holes = !fp.physical_drills.is_empty();
    let (h, w) = p.raster.bottom_z.dim();
    let mut cells = vec![0u8; w * h];
    for r in 0..h {
        for c in 0..w {
            let z = p.raster.bottom_z[(r, c)];
            if !z.is_finite() {
                continue;
            }
            let over = z + p.shift[2];
            let pin = has_holes && over < -PIN_DEPTH_MM;
            let contact = if has_holes { over.abs() <= CONTACT_MM } else { z <= p.raster.z_min + CONTACT_MM };
            cells[r * w + c] = if pin || contact { 2 } else { 1 };
        }
    }
    let rings = |v: &[PadShape]| v.iter().flat_map(|s| raster::pad_to_polygon(s).rings).collect::<Vec<_>>();
    Ok(Picture {
        x0: p.raster.bounds[0] + p.shift[0],
        y0: p.raster.bounds[1] + p.shift[1],
        res: p.raster.resolution_mm,
        w,
        h,
        cells,
        pads: rings(&fp.pads),
        drills: rings(&fp.physical_drills),
    })
}

/// The model's bounding box in the file's own frame, as this crate's tessellator reads it:
/// [min x, min y, min z, max x, max y, max z] in mm.  For comparing with another STEP reader.
pub fn model_box(step: &[u8]) -> Result<[f64; 6]> {
    let mesh = mesh::tessellate(step)?;
    let mut b = [f64::INFINITY, f64::INFINITY, f64::INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY];
    for i in 0..mesh.num_vertices() {
        let v = mesh.vertex(i);
        for k in 0..3 {
            b[k] = b[k].min(v[k]);
            b[k + 3] = b[k + 3].max(v[k]);
        }
    }
    if !b[0].is_finite() {
        return Err(anyhow!("the model has no surface"));
    }
    Ok(b)
}
