/*
 * Junction engine: KiCad's board jobs (exporters, importers, format conversion) by name.
 *
 * This program is free software: you can redistribute it and/or modify it under the
 * terms of the GNU General Public License as published by the Free Software
 * Foundation, either version 3 of the License, or (at your option) any later version.
 */

#ifndef JUNCTION_ENGINE_JOBS_H
#define JUNCTION_ENGINE_JOBS_H

#include <string>
#include <vector>

#include <nlohmann/json.hpp>

/**
 * Run one job with kicad-cli's own handler.
 *
 *   { "job": "gerbers", "input": "<board file>", "output": "<file or folder>",
 *     "settings": { ... the job's parameters as a jobset stores them ... },
 *     "vars": { "NAME": "value" }, "list": "<folder to list afterwards>" }
 *
 * The answer: { ok, code (kicad-cli's exit code), messages: [ { severity, text } ],
 * outputs: [ paths the job reported ], files: [ { name, bytes } ] under "list" }.
 *
 * No board may be open in the settings manager while this runs: the handler loads the
 * project of the board it is given as the active one.
 */
nlohmann::json RunEngineJob( const nlohmann::json& aRequest, const std::string& aDefaultInput );

/// The job types RunEngineJob knows.
std::vector<std::string> EngineJobTypes();

#endif
