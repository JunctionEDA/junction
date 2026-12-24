/*
 * This program source code file is part of Junction, a KiCad fork.
 *
 * This program is free software: you can redistribute it and/or modify it under the terms of the GNU General
 * Public License as published by the Free Software Foundation, either version 3 of the License, or (at your
 * option) any later version.
 */

#pragma once

#include <map>
#include <string>
#include <vector>

/**
 * The manufacturer stackups of Board Setup > Physical Stackup, read from fab_stackups_data.h (generated from the web
 * editor's fab-stackups.ts, so both editors offer the same stackups), and the order options that pick one: one
 * dropdown per option (layers, thickness, outer and inner copper, residual copper, material, stackup), each offering
 * only the values a published build still has after the options above it.
 */
namespace FAB_STACKUPS
{

struct SUBLAYER
{
    double      thickness = 0;      // mm
    std::string material;
    double      epsilonR = 1;
    double      lossTangent = 0;
    std::string color;
};

/// One row of the stack, top to bottom: silkscreen, paste, mask, copper, dielectric ("core" / "prepreg") ...
struct ROW
{
    std::string           name;     // F.SilkS, F.Cu, In1.Cu, dielectric 1, ...
    std::string           type;     // "copper", "core", "prepreg", "Top Solder Mask", ...
    std::string           material;
    double                thickness = 0;
    bool                  hasThickness = false;
    double                epsilonR = 1;
    double                lossTangent = 0;
    std::string           color;
    std::vector<SUBLAYER> subs;     // the other sheets pressed into a dielectric gap
    std::string           colorKind; // mask rows: "mask", "coverlay" or "" (no colour)
};

struct BUILD
{
    std::string id, vendor, type, derived, source, checked;
    double      nominal = 0, stack = 0, w50 = 0;
    int         copper = 2;          // KiCad copper layers of the stack
    bool        flexPart = false;    // a rigid-flex build with a flex part
    std::string flexJson;            // that part as junction.rigid_flex.stackups[] keeps it (JSON)
    std::map<std::string, std::pair<std::string, double>> opts;   // option key -> [value, sort key]
    std::vector<ROW> rows;
};

struct VENDOR
{
    std::string name;
    std::vector<std::string> mask, silk, coverlay;
    std::map<std::string, std::string> pages, notes;   // per board type
};

struct OPTION_DIM
{
    std::string              key, label;
    std::vector<std::string> values;
    std::string              value;
};

struct DATA
{
    std::string checked;
    std::vector<std::pair<std::string, std::string>> types;   // board type id, label
    std::vector<std::pair<std::string, std::string>> keys;    // option key, label
    std::vector<std::string>                         always;  // options shown even with one value
    std::vector<VENDOR>                              vendors;
    std::vector<BUILD>                               builds;
    std::map<std::string, std::string>               customColors;   // label -> #RRGGBBAA
    std::string                                      rigidFlexDefaults; // junction.rigid_flex with no stackups (JSON)
};

/// The stackups, parsed once.
const DATA& Get();

/**
 * The dropdowns of one fab and board type given the options picked so far (a pick no longer offered falls back to
 * aPrefer's value, else the first), and the build they resolve to (nullptr when the fab publishes none).
 */
const BUILD* Resolve( const std::string& aVendor, const std::string& aType,
                      const std::map<std::string, std::string>& aPicks,
                      const std::map<std::string, std::string>& aPrefer,
                      std::vector<OPTION_DIM>& aDims, int* aCount = nullptr );

/**
 * The project file's rigid-flex settings (its junction.rigid_flex object, null when it has none) with the flex part
 * of a rigid-flex build added, replacing a stackup of the same name: what Place > Rigid-Flex > Rigid-Flex Setup keeps.
 */
std::string WithFlexPart( const std::string& aRigidFlexJson, const BUILD& aBuild );

/// The label a colour is offered under (a custom #RRGGBBAA colour's name, else the colour itself).
std::string ColorLabel( const std::string& aColor );

} // namespace FAB_STACKUPS
