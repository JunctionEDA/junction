// The board autorouter (bundled into static/dist/autoroute.js; registers PcbAutoRouter on the global).
import { route, routeRuns, Router, isSupply, pairName, netKind } from "./route";
import { fanout, padRows } from "./fanout";
import { stackupOf, traceOn, z0, zdiff, widthFor, usualImpedance } from "./impedance";
import { probe, featuresOf, costOf } from "./probe";
import { DEFAULT_WEIGHTS, PROVENANCE, TRAINED } from "./weights";
import { autoroute, install, open, summaryText } from "./ui";
import { place, placementChanges, placeCandidates, placementCost } from "./place";
import { evaluate } from "./evaluate";
import { boardSquareCorners, findSquareCorners } from "./corners";
import { autoplace, openPlace, placeSummaryText } from "./placeui";
import { openSketchPlace, openSketchRoute, sketchNets, sketchPlace, sketchPlaceText, sketchRoute, sketchRouteText } from "./sketchui";
import { activeConnections, activeRoute, activeRouteSettings, activeRouteText, multiRoutePlan, multiRouteStarts, openActiveRoute, openActiveRouteSettings, openRouteMultiple, selectionPicks } from "./activeui";

const api = { route, routeRuns, fanout, padRows, boardSquareCorners, findSquareCorners, Router, isSupply, pairName, netKind, impedance: { stackupOf, traceOn, z0, zdiff, widthFor, usualImpedance }, place, placementChanges, placeCandidates, placementCost, evaluate, autoplace, openPlace, placeSummaryText, autoroute, open, summaryText, probe, featuresOf, costOf, DEFAULT_WEIGHTS, TRAINED, PROVENANCE, openSketchRoute, openSketchPlace, sketchRoute, sketchPlace, sketchNets, sketchRouteText, sketchPlaceText, openActiveRoute, openActiveRouteSettings, openRouteMultiple, activeRoute, activeConnections, activeRouteText, activeRouteSettings, selectionPicks, multiRoutePlan, multiRouteStarts };
(globalThis as unknown as { PcbAutoRouter: typeof api }).PcbAutoRouter = api;
install();
export default api;
