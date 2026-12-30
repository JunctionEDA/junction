---
title: Importing meshes and drawings, exporting assemblies
summary: Bring an STL, OBJ or 3MF mesh into a part studio, put a DXF or SVG drawing into a sketch, and export a whole assembly as one file.
section: mech
order: 3
new: true
where: In a part studio, Import (or drop the file on the model). In a sketch, Insert DXF/SVG. In an assembly, Export…
keywords: [stl, obj, 3mf, mesh, scan, triangles, convert to solid, dxf, svg, insert, import, export, assembly, step, gltf, glb, brep, zip]
---
## Import a mesh

**Import** in a part studio takes STEP and BREP files and now also **STL**, **OBJ** and **3MF** meshes. Pick the file, or drop it on the model. The file is stored with the project, so everyone sees the same part, and an **Import mesh** feature appears in the feature list.

Edit the feature to change how the file is read:

| Field | What it does |
|---|---|
| **Bring in as** | **Mesh (a face per triangle)** or **Solid (flat faces merged)**. |
| **File unit** | **As the file says (else mm)**, millimetres, centimetres, metres or inches. STL and OBJ files do not say their unit. |
| **Scale** | A factor on every length of the file. |
| **Bodies** | **One per separate piece** or **One body**. A mesh in more than 60 pieces stays one body. |
| **Reduce a large mesh** | Off at first. On: a file of more than 60,000 triangles is brought in with that many. Nearby corners are merged, so fine detail is lost. |

A closed mesh is a solid: it has a volume and a mass, and you can section it, cut it, add to it, export it and place it in an assembly. An open mesh is a surface. The feature's note gives the triangle count, the size, whether the mesh is closed, and its volume and area.

### Convert to solid

Set **Bring in as** to **Solid (flat faces merged)**. The triangles that lie in one plane become one face, so a cube of 12 triangles has 6 faces you can sketch on and refer to. The mesh must be closed. If it is not, the feature says how many open edges it has: repair it in a mesh tool, or bring it in as a mesh.

### Limits

- A mesh of more than **60,000 triangles** is refused unless **Reduce a large mesh** is on, because every triangle becomes a face. Turned on, the mesh is brought in reduced to that many, and the feature warns from how many triangles to how many. The assistant does the same with `reduce`. For more care, reduce the file yourself first (in MeshLab: Filters › Remeshing › Quadric Edge Collapse Decimation; in Blender: the Decimate modifier) and import it again.
- Curved faces stay triangles. Convert to solid merges flat faces only.
- IGES files are not read. Save the model as STEP.

## Insert a DXF or SVG into a sketch

Open a sketch, then run **Insert DXF/SVG** and choose the file. Its lines, arcs, circles, ellipses and curves become curves of the sketch, and ends that meet are joined, so a closed outline in the file is a region you can extrude.

| Field | Choices |
|---|---|
| **File unit** | As the file says, millimetres, centimetres, metres, inches or pixels (1/96 inch). |
| **Scale** | A factor on every length of the drawing. |
| **Position** | **As in the file**, **Lower left corner on the origin** or **Centre on the origin**. |

- **DXF:** lines, circles, arcs, polylines (their arcs stay arcs), ellipses, splines, points and blocks, from model space. Text, dimensions, hatches and images are left out and counted.
- **SVG:** paths, rectangles, circles, ellipses, lines, polylines and polygons, with their transforms. Text, images and `use` are left out and counted. Fill and stroke are ignored.

If no sketch is open, Junction says "Open a sketch first: a DXF or SVG drawing goes into a sketch."

## Export an assembly

In an assembly, **Export…** downloads every instance where it stands, or only the selected ones, as one file. Choose **STEP**, **STL**, **3MF**, **glTF**, **OBJ** or **BREP**. STEP keeps exact solids with a named product per part and its colour. Under **Files** you can instead get each instance as a file of its own, in a `.zip`.

Parts are exported where the mates put them, not exploded.

## Pin to a version

A part in an assembly normally follows its part studio live. It can be **pinned** so that later changes to the part do not reach it.

- **An assembly instance** is pinned through the assistant only: there is no button in the assembly page. Ask it to pin an instance to the part studio as it is now, or to an earlier point of its history, and to let it follow again. The assistant's reading of the assembly shows which instances are pinned.
- **Derived** has **Pinned at edit** in its dialog: 0 follows the source live, a number pins the feature to the source as it was after that many edits.

The version something is pinned to is kept for as long as it is pinned, however old it gets.

Limits: only parts of a part studio can be pinned, not sub-assemblies, boards or model files. A pinned part is built with today's project variables and today's Derived sources, so those can still change it.
