#!/bin/sh
# Build and run check_mesh_to_step against an OpenCascade install (OCCT=/path with include/opencascade and lib).
#   OCCT=/opt/occt tools/model-convert/run-check.sh MODEL.wrl [REFERENCE.step]
set -e
here=$(cd "$(dirname "$0")" && pwd)
: "${OCCT:?set OCCT to an OpenCascade prefix}"
out=${TMPDIR:-/tmp}/check_mesh_to_step
g++ -std=c++17 -O1 -DMESH_TO_STEP_CORE_ONLY -I"$OCCT/include/opencascade" \
    "$here/check_mesh_to_step.cpp" "$here/../../pcbnew/exporters/step/mesh_to_step.cpp" -o "$out" \
    -L"$OCCT/lib" -Wl,-rpath,"$OCCT/lib" -Wl,--allow-shlib-undefined \
    -lTKXDESTEP -lTKSTEP -lTKSTEPAttr -lTKSTEP209 -lTKSTEPBase -lTKXCAF -lTKXSBase -lTKVCAF -lTKCAF -lTKLCAF \
    -lTKCDF -lTKShHealing -lTKBool -lTKBO -lTKPrim -lTKTopAlgo -lTKGeomAlgo -lTKBRep -lTKGeomBase -lTKG3d -lTKG2d \
    -lTKMath -lTKernel
"$out" "$1" "${TMPDIR:-/tmp}/$(basename "$1" .wrl).converted.step" ${2:+"$2"}
