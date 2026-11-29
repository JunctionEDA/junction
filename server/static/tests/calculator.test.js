// calculator.test.js — Tools > Calculator Tools against KiCad's pcb_calculator: the transmission line types added
// to web/domains/pcb/calculator/transline.ts (COAX, COPLANAR with and without the back metal, RECTWAVEGUIDE,
// TWISTEDPAIR, from pcb_calculator/transline/*.cpp and common/transline_calculations/*.cpp), the PANEL_TRANSLINE
// model (transline-panel.ts), IEC 60664 (iec60664.ts), RES_EQUIV_CALC and the other panels' models
// (panels-model.ts), and the fusing current and "%g" fixes in model.ts.
// TL_REF, IEC_REF and RCALC_REF are the numbers the KiCad C++ prints when compiled as it is
// (transline_calculations + transline, calculator_panels/iec60664.cpp, resistor_substitution_utils.cpp + eseries.cpp)
// and driven with the inputs below; the other expectations follow the C++ formulas step by step.
// Run: node server/static/tests/calculator.test.js
"use strict";
const path = require("path"), assert = require("assert/strict");
const { webPath } = require("./web-path");
const esbuild = require(path.join(__dirname, "..", "..", "node_modules", "esbuild"));
const load = (rel) => { const b = esbuild.buildSync({ entryPoints: [webPath(...rel)], bundle: true, format: "cjs", write: false, logLevel: "silent", platform: "node" }); const m = { exports: {} }; new Function("module", "exports", "require", b.outputFiles[0].text)(m, m.exports, require); return m.exports; };
const TL = load(["calculator", "transline.ts"]), TP = load(["calculator", "transline-panel.ts"]), IEC = load(["calculator", "iec60664.ts"]);
const PM = load(["calculator", "panels-model.ts"]), M = load(["calculator", "model.ts"]), H = load(["generated", "help-html.ts"]);
const P = TL.TCP;

let passed = 0, failed = 0;
function test(name, fn) { try { fn(); passed++; console.log("  ok   " + name); } catch (e) { failed++; console.log("  FAIL " + name + "\n       " + (e.stack || String(e)).split("\n").slice(0, 6).join("\n       ")); } }
const rel = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps * Math.max(1, Math.abs(b)), `${a} != ${b}`);
const TL_REF = "coaxA 9=0.00295/0 7=0.0009/0 10=1/0 21=1214.8671925891/0 18=49.119324581583/0 27=34208217829.8626/0 24=3.30030714356446e-07/0 25=1.05522023597348/0 0=2.1/0 26=2.12692582169986/0\ncoaxTE 'H(1,1) ' TM ''\ncoaxS 9=0.00301346393974183/0 7=0.0009/0 10=0.0012347028622966/0 21=1.5/0 18=50/0 27=33653469323.5628/0 24=3.30030714356446e-07/0 25=0.00130288344570976/0 0=2.1/0 26=0.00256716512801653/0\ncpwA 6=0.0003/0 10=0.05/0 8=0.00015/0 21=3.01735441957579/0 24=1.47594222392766e-06/0 25=0.174391355032603/0 26=0.0990307258378385/0 18=63.459883511437/0 31=48.1499645603517/0 28=2.0726898481147/0\ncpwS 6=0.000799572561440826/0 10=0.0174811809970965/0 8=0.00015/0 21=1/0 24=1.47594222392766e-06/0 25=0.0517133749665765/0 26=0.0239235879131233/0 18=50/0 31=45.6424429233351/0 28=1.86243077315881/0\ngcpwA 6=0.0003/0 10=0.05/0 8=0.00015/0 21=3.37200889207199/0 24=1.47594222392766e-06/0 25=0.185851702674201/0 26=0.110673773905915/0 18=51.0290075807192/0 31=53.8094257661927/0 28=2.58856509989395/0\ngcpwS 6=0.0003/0 10=0.0149844616913026/0 8=0.000137041915470393/0 21=1/0 24=1.47594222392766e-06/0 25=0.0536640107120897/0 26=0.0342953850183069/0 18=50/0 31=53.2474120412068/0 28=2.53477483171182/0\nrwgA 6=0.02286/0 10=0.1/0 8=0.01016/0 21=61.355085709675/0 18=386.064990139032/0 24=3.81086643549078e-07/0 27=6557140376.20297/0 25=0/0 26=0.235263669830101/0 28=0.952226566763076/0\nrwgTE 'H(0,1) H(0,2) H(1,0) H(1,1) H(2,0) H(2,1) H(3,0) H(3,1) H(4,0) ' TM 'E(1,1) E(2,1) E(3,1) '\nrwgS 6=0.012109305047984/0 10=0.0126651479569655/0 8=0.01016/0 21=2/0 18=500/0 24=6.60061428712893e-07/0 27=8542044708.45461/0 25=0.0321301295453368/0 26=0.00320412188831946/0 28=0.270334721987626/0\nrwgTE 'H(1,0) ' TM ''\ntpA 9=0.001/0 7=0.0005/0 10=2/0 21=5.27620788241007/0 18=125.464207498348/0 24=6.60061428712893e-06/0 25=0.124119091652321/0 26=0.267824623218032/0 28=1.58440233806196/0\ntpS 9=0.001/0 7=0.000623683053992847/0 10=0.189530060658493/0 21=0.5/0 18=100/0 24=6.60061428712893e-06/0 25=0.0117621494848707/0 26=0.0281776217737065/0 28=1.58440233806196/0\n";
const IEC_REF = [[0,0.0033333333333333335,0.080000000000000002,0.01],[1499,-1,-15.199999999999999,-15.199999999999999],[2998,0.25,20.719999999999999,20.719999999999999],[4497,0.48259999999999997,1.4478,1.4478],[5996,0.25,3,3],[7495,0.25,25,25],[8994,-1,-34,-34],[10493,0.25,22.495999999999999,22.495999999999999],[11992,0.25,9.1199999999999992,9.1199999999999992],[13491,0.42333333333333334,20,1.27],[14990,0.25,8,8],[16489,-1,-0.01,-0.01],[17988,0.25,50.32,50.32],[19487,0.25,20,17.327999999999999],[20986,0.25,5.7000000000000002,5.7000000000000002],[22485,0.25,3,3],[23984,-1,-0.040000000000000001,-0.040000000000000001],[25483,0.049333333333333333,50,0.14799999999999999],[26982,0.25,38.759999999999998,38.759999999999998],[28481,0.25,15.199999999999999,15.199999999999999],[29980,0.25,5.7000000000000002,5.7000000000000002],[31479,-1,-8,-8],[32978,0.098666666666666666,10,0.29599999999999999],[34477,0.56999999999999995,3.2000000000000002,1.71],[35976,1,34,34],[37475,1,63,15.199999999999999],[38974,-1,-3,-3],[40473,0.12826666666666667,3.2000000000000002,0.38480000000000003],[41972,0.075999999999999998,1.8,0.22799999999999998],[43471,1,8,8],[44970,1,34,34],[46469,-1,-5.7000000000000002,-5.7000000000000002],[47968,1,20.719999999999999,20.719999999999999],[49467,0.098799999999999999,0.40000000000000002,0.2964],[50966,0.5,50,1.5],[52465,1,25,25],[53964,-1,-15.199999999999999,-15.199999999999999],[55463,1,8.4359999999999999,8.4359999999999999],[56962,0.48259999999999997,50,1.4478],[58461,0.08666666666666667,10,0.26000000000000001],[59960,1,8,8],[61459,-1,-34,-34],[62958,1,50,22.495999999999999],[64457,1,15.959999999999999,15.959999999999999],[65956,0.42333333333333334,5,1.27],[67455,1.5,3,3],[68954,-1,-25,-25],[70453,1.5,50.32,50.32],[71952,1.5,17.327999999999999,17.327999999999999],[73451,1.5,8,8],[74950,0.42333333333333334,1.27,1.27],[76449,-1,-8,-8],[77948,0.39466666666666667,9,1.1839999999999999],[79447,1.5,38.759999999999998,38.759999999999998],[80946,1.5,15.199999999999999,15.199999999999999],[82445,1.5,32,5.7000000000000002],[83944,-1,-3,-3],[85443,0.39466666666666667,4,1.1839999999999999],[86942,0.30399999999999999,1,0.91199999999999992],[88441,1.5,34,34],[89940,1.5,15.199999999999999,15.199999999999999],[91439,-1,-1.27,-1.27],[92938,1.5,20.719999999999999,20.719999999999999],[94437,0.30399999999999999,80,0.91199999999999992],[95936,0.5,16,1.5],[97435,1.5,34,34],[98934,-1,-5.7000000000000002,-5.7000000000000002],[100433,-1,4.4399999999999995,4.4399999999999995],[101932,0.60799999999999998,1.8239999999999998,1.8239999999999998],[103431,0.53333333333333333,1.6000000000000001,1.6000000000000001],[104930,-1,8,8],[106429,-1,-15.199999999999999,-15.199999999999999],[107928,-1,8.4359999999999999,8.4359999999999999],[109427,-1,15.959999999999999,15.959999999999999],[110926,0.53333333333333333,1.6000000000000001,1.6000000000000001],[112425,0.53333333333333333,1.6000000000000001,1.6000000000000001],[113924,-1,-34,-34],[115423,-1,22.495999999999999,22.495999999999999],[116922,-1,6.4979999999999993,6.4979999999999993],[118421,0.53333333333333333,1.6000000000000001,1.6000000000000001],[119920,0.53333333333333333,1.6000000000000001,1.6000000000000001],[121419,-1,-8,-8],[122918,-1,50.32,50.32],[124417,-1,17.327999999999999,17.327999999999999],[125916,-1,14,14],[127415,0.53333333333333333,1.6000000000000001,1.6000000000000001],[128914,-1,-3,-3],[130413,0.78933333333333333,2.3679999999999999,2.3679999999999999],[131912,0.25,38.759999999999998,38.759999999999998],[133411,0.25,15.199999999999999,15.199999999999999],[134910,0.25,8,8],[136409,-1,-0.5,-0.5],[137908,0.25,20,11.84],[139407,0.0037999999999999996,3.2000000000000002,0.011399999999999999],[140906,0.25,34,34],[142405,0.25,25,25],[143904,-1,-1.27,-1.27],[145403,0.25,4.4399999999999995,4.4399999999999995],[146902,0.015199999999999998,1,0.045599999999999995],[148401,0.049999999999999996,0.17999999999999999,0.14999999999999999],[149900,0.25,34,34],[151399,-1,-8,-8],[152898,0.62653333333333328,1.8795999999999999,1.8795999999999999],[154397,0.25,15.959999999999999,15.959999999999999],[155896,0.013333333333333334,50,0.040000000000000001],[157395,0.5,7.5,1.5],[158894,-1,-25,-25],[160393,0.25,8.4359999999999999,8.4359999999999999],[161892,0.25,50,3.4199999999999999],[163391,0.08666666666666667,7.5,0.26000000000000001],[164890,0.066666666666666666,3.2000000000000002,0.20000000000000001],[166389,-1,-34,-34],[167888,1,63,22.495999999999999],[169387,1,10,6.4979999999999993],[170886,1,14,14],[172385,0.08666666666666667,1.8,0.26000000000000001],[173884,-1,-3,-3],[175383,1,50.32,50.32],[176882,1,17.327999999999999,17.327999999999999],[178381,1,5.7000000000000002,5.7000000000000002],[179880,1,8,8],[181379,-1,-0.20000000000000001,-0.20000000000000001],[182878,1,11.84,11.84],[184377,1,38.759999999999998,38.759999999999998],[185876,1,15.199999999999999,15.199999999999999],[187375,1,50,14],[188874,-1,-0.26000000000000001,-0.26000000000000001],[190373,1,4.4399999999999995,4.4399999999999995],[191872,0.075999999999999998,1.2,0.22799999999999998],[193371,1,50,34],[194870,1,15.199999999999999,15.199999999999999],[196369,-1,-8,-8],[197868,0.39466666666666667,1.5,1.1839999999999999],[199367,1.5,9.1199999999999992,9.1199999999999992],[200866,0.26666666666666666,25,0.80000000000000004],[202365,1.5,34,34],[203864,-1,-25,-25],[205363,0.62653333333333328,1.8795999999999999,1.8795999999999999],[206862,1.5,28,3.4199999999999999],[208361,0.26666666666666666,9,0.80000000000000004],[209860,0.26666666666666666,3.6000000000000001,0.80000000000000004],[211359,-1,-15.199999999999999,-15.199999999999999],[212858,1.5,28,11.84],[214357,0.48259999999999997,10,1.4478],[215856,1.5,14,14],[217355,0.26666666666666666,1,0.80000000000000004],[218854,-1,-34,-34],[220353,1.5,37,37],[221852,1.5,6.4979999999999993,6.4979999999999993],[223351,1.5,5.5,5.5],[224850,0.26666666666666666,80,0.80000000000000004],[226349,-1,-0.80000000000000004,-0.80000000000000004],[227848,1.5,50.32,50.32],[229347,-1,17.327999999999999,17.327999999999999],[230846,-1,5.7000000000000002,5.7000000000000002],[232345,-1,14,14],[233844,-1,-1.6000000000000001,-1.6000000000000001],[235343,-1,4.4399999999999995,4.4399999999999995],[236842,-1,38.759999999999998,38.759999999999998],[238341,-1,15.199999999999999,15.199999999999999],[239840,-1,5.7000000000000002,5.7000000000000002],[241339,-1,-8,-8],[242838,0.78933333333333333,2.3679999999999999,2.3679999999999999],[244337,-1,9.1199999999999992,9.1199999999999992],[245836,-1,34,34],[247335,-1,15.199999999999999,15.199999999999999],[248834,-1,-14,-14],[250333,0.78933333333333333,2.3679999999999999,2.3679999999999999],[251832,-1,3.4199999999999999,3.4199999999999999],[253331,0.53333333333333333,1.6000000000000001,1.6000000000000001],[254830,-1,34,34],[256329,-1,-5.7000000000000002,-5.7000000000000002],[257828,-1,11.84,11.84],[259327,0.60799999999999998,1.8239999999999998,1.8239999999999998],[260826,-1,14,14],[262325,0.013333333333333334,40,0.040000000000000001],[263824,-1,-34,-34],[265323,0.25,88.799999999999997,88.799999999999997],[266822,0.25,4.3319999999999999,4.3319999999999999],[268321,0.25,40,5.5],[269820,0.043333333333333335,6.4000000000000004,0.13],[271319,-1,-77,-77],[272818,0.25,50.32,50.32],[274317,0.25,40,15.959999999999999],[275816,0.25,6.4000000000000004,3.7999999999999998],[277315,0.25,25,25],[278814,-1,-0.10000000000000001,-0.10000000000000001],[280313,0.25,113.95999999999999,113.95999999999999],[281812,0.25,68.399999999999991,68.399999999999991],[283311,0.25,11,11],[284810,0.25,8,8],[286309,-1,-0.13,-0.13],[287808,0.49333333333333335,15,1.48],[289307,0.25,87.779999999999987,87.779999999999987],[290806,0.25,34,34],[292305,0.25,100,11],[293804,-1,-25,-25],[295303,0.098666666666666666,6.4000000000000004,0.29599999999999999],[296802,1,6.2699999999999996,6.2699999999999996],[298301,1,126,77],[299800,1,34,34],[301299,-1,-8,-8],[302798,1,20.719999999999999,20.719999999999999],[304297,0.56999999999999995,1.71,1.71],[305796,1,72,14],[307295,1,77,77],[308794,-1,-11,-11],[310293,1,88.799999999999997,88.799999999999997],[311792,0.48259999999999997,100,1.4478],[313291,1,20,5.5],[314790,0.066666666666666666,8,0.20000000000000001],[316289,-1,-34,-34],[317788,1,100,16.280000000000001],[319287,1,15.959999999999999,15.959999999999999],[320786,0.5,8,1.5],[322285,1,25,25],[323784,-1,-77,-77],[325283,1,50.32,50.32],[326782,1,68.399999999999991,68.399999999999991],[328281,1.5,3.7999999999999998,3.7999999999999998],[329780,1.5,5.5,5.5],[331279,-1,-0.80000000000000004,-0.80000000000000004],[332778,1.5,113.95999999999999,113.95999999999999],[334277,1.5,38.759999999999998,38.759999999999998],[335776,1.5,14,14],[337275,1.5,56,3.7999999999999998],[338774,-1,-25,-25],[340273,0.39466666666666667,7.2000000000000002,1.1839999999999999],[341772,1.5,87.779999999999987,87.779999999999987],[343271,1.5,60,60],[344770,1.5,20,11],[346269,-1,-8,-8],[347768,1.5,20.719999999999999,20.719999999999999],[349267,0.37999999999999995,160,1.1399999999999999],[350766,1.5,77,77],[352265,1.5,34,34],[353764,-1,-3.7999999999999998,-3.7999999999999998],[355263,1.5,160,37],[356762,0.30399999999999999,32,0.91199999999999992],[358261,1.5,12.6,5.5],[359760,1.5,77,77],[361259,-1,-11,-11],[362758,-1,11.84,11.84],[364257,-1,15.959999999999999,15.959999999999999],[365756,0.53333333333333333,1.6000000000000001,1.6000000000000001],[367255,-1,14,14],[368754,-1,-34,-34],[370253,-1,16.280000000000001,16.280000000000001],[371752,-1,68.399999999999991,68.399999999999991],[373251,0.53333333333333333,1.6000000000000001,1.6000000000000001],[374750,-1,5.5,5.5],[376249,-1,-77,-77],[377748,-1,50.32,50.32],[379247,-1,12.539999999999999,12.539999999999999],[380746,-1,14,14],[382245,0.53333333333333333,1.6000000000000001,1.6000000000000001],[383744,-1,-25,-25],[385243,-1,113.95999999999999,113.95999999999999],[386742,-1,38.759999999999998,38.759999999999998],[388241,-1,60,60],[389740,-1,3.7999999999999998,3.7999999999999998],[391239,-1,-8,-8],[392738,0.78933333333333333,2.3679999999999999,2.3679999999999999]];
const RCALC_REF = "0 1234 ; 100R + 100R = 200 ; 100R + 100R + 100R = 300 ; 100R + 100R + 100R + 100R = 400\n0 4700 ; 10K | 10K = 5000 ; 10K | 100K | 10K = 4761.9047619047624 ; 100K | 1M | 10K | 10K = 4739.336492890995\n0 3.3 ; 10R | 10R = 5 ; 10R | 10R | 10R = 3.3333333333333335 ; 10R | 10R | 10R | 1K = 3.3222591362126246\n0 999 ; 1K | 1M = 999.00099900099895 ; (10R + 1M) | 1K = 999.00100898092921 ; 1K | (1M + (10R | 10R)) = 999.00100399098903\n0 12345 ; 1K + 10K = 11000 ; 1K + 10K + 1K = 12000 ; 100R + 10K + 1K + 1K = 12100\n0 777777 ; 10R + 1M = 1000010 ; (1M + 1M) | 1M = 666666.66666666663 ; 100K + (1M | (1M + 1M)) = 766666.66666666663\n0 2500 ; 1K + 1K = 2000 ; 100R + 1K + 1K = 2100 ; (1K | 1K) + 1K + 1K = 2500\n0 15000 ; 1K + 10K = 11000 ; (10K | 10K) + 10K = 15000 ; none\n0 680 ; 1K | 1K = 500 ; (1K + 1K) | 1K = 666.66666666666663 ; 1K | (100R + 1K + 1K) = 677.41935483870964\n0 101 ; 100R | 1M = 99.990000999900005 ; (100R | 1K) + 10R = 100.90909090909091 ; 10R + (100R | (10R + 1K)) = 100.99099099099099\n0 3.9e+06 ; 1M + 1M = 2000000 ; 1M + 1M + 1M = 3000000 ; 1M + 1M + 1M + 1M = 4000000\n0 47.5 ; 100R | 100R = 50 ; 100R | 100R | 1K = 47.61904761904762 ; 100R | 100K | 100R | 1K = 47.596382674916711\n0 33333 ; 10K + 10K = 20000 ; 100K | 100K | 100K = 33333.333333333336 ; (10R + 100K) | 100K | 100K = 33334.444370375306\n0 1000 ; 100R + 100R = 200 ; 100R + 100R + 100R = 300 ; 100R + 100R + 100R + 100R = 400\n1 1234 ; 2K2 | 2K2 = 1100 ; (470R + 2K2) | 2K2 = 1206.1601642710473 ; (100R + 2K2) | (470R + 2K2) = 1235.6136820925553\n1 4700 ; 10K | 10K = 5000 ; 10K | 100K | 10K = 4761.9047619047624 ; 47K | (220R + (10K | 10K)) = 4698.1999234009954\n1 3.3 ; 10R | 10R = 5 ; 10R | 10R | 10R = 3.3333333333333335 ; 10R | 10R | 10R | 470R = 3.3098591549295775\n1 999 ; 1K | 1M = 999.00099900099895 ; (10R + 1M) | 1K = 999.00100898092921 ; 1K | (1M + (10R | 10R)) = 999.00100399098903\n1 12345 ; 2K2 + 10K = 12200 ; (4K7 | 4K7) + 10K = 12350 ; 10K + (1M | 4K7 | 4K7) = 12344.490447448496\n1 777777 ; 220K + 470K = 690000 ; (470K | 1M) + 470K = 789727.8911564626 ; 470K + (1M | (220K + 220K)) = 775555.5555555555\n1 2500 ; 220R + 2K2 = 2420 ; (2K2 | 4K7) + 1K = 2498.550724637681 ; (1K | 1K) + 1K + 1K = 2500\n1 15000 ; 22K | 47K = 14985.507246376812 ; (10K | 10K) + 10K = 15000 ; none\n1 680 ; 1K | 2K2 = 687.5 ; (220R + 470R) | 47K = 680.01677500524215 ; 100R + 470R + (220R | 220R) = 680\n1 101 ; 100R | 1M = 99.990000999900005 ; (100R | 1K) + 10R = 100.90909090909091 ; 10R + 22R + 22R + 47R = 101\n1 3.9e+06 ; 1M + 1M = 2000000 ; 1M + 1M + 1M = 3000000 ; 1M + 1M + 1M + 1M = 4000000\n1 47.5 ; 47R | 1M = 46.997791103818123 ; 100R | 100R | 1K = 47.61904761904762 ; 100R | 100R | 1K | 22K = 47.516198704103672\n1 33333 ; 10K + 22K = 32000 ; 100K | 100K | 100K = 33333.333333333336 ; (10R + 100K) | 100K | 100K = 33334.444370375306\n1 1000 ; 470R + 470R = 940 ; 2K2 | 10K | 2K2 = 990.99099099099089 ; 22K | 22K | 2K2 | 2K2 = 1000\n2 1234 ; 1K5 | 6K8 = 1228.9156626506024 ; (150R + 6K8) | 1K5 = 1233.7278106508875 ; (680R + 6K8) | 1K5 | 100K = 1234.0247684828753\n2 4700 ; 6K8 | 15K = 4678.899082568807 ; 1K + 1K5 + 2K2 = 4700 ; none\n2 3.3 ; 10R | 10R = 5 ; 10R | 10R | 10R = 3.3333333333333335 ; 10R | 10R | 10R | 330R = 3.2999999999999998\n2 999 ; 1K | 1M = 999.00099900099895 ; (10R + 1M) | 1K = 999.00100898092921 ; 1K | (680K + (470K | 1M)) = 999.00072736171626\n2 12345 ; 15K | 68K = 12289.156626506025 ; 150R + 10K + 2K2 = 12350 ; 470R + (15K | (10K + 47K)) = 12345\n2 777777 ; 100K + 680K = 780000 ; 100K + 680K + 10R = 780010 ; (100K | 1M) + 6K8 + 680K = 777709.09090909094\n2 2500 ; 1K + 1K5 = 2500 ; none ; none\n2 15000 ; 22K | 47K = 14985.507246376812 ; (10K | 10K) + 10K = 15000 ; none\n2 680 ; 1K | 2K2 = 687.5 ; (220R + 470R) | 47K = 680.01677500524215 ; 10R + 330R + 10R + 330R = 680\n2 101 ; 33R + 68R = 101 ; none ; none\n2 3.9e+06 ; 1M + 1M = 2000000 ; 1M + 1M + 1M = 3000000 ; 1M + 1M + 1M + 1M = 4000000\n2 47.5 ; 15R + 33R = 48 ; (33R | 2K2) + 15R = 47.512315270935957 ; 10R + (100R | 100R | 150R) = 47.5\n2 33333 ; 330R + 33K = 33330 ; 100K | 100K | 100K = 33333.333333333336 ; 150R + 150R + 33R + 33K = 33333\n2 1000 ; 330R + 680R = 1010 ; (1K5 + 1K5) | 1K5 = 1000 ; none\n3 1234 ; 33R + 1K2 = 1233 ; (68R | 68R) + 1K2 = 1234 ; none\n3 4700 ; 820R + 3K9 = 4720 ; 1K + 2K7 + 1K = 4700 ; none\n3 3.3 ; 10R | 10R = 5 ; 10R | 10R | 10R = 3.3333333333333335 ; 10R | 10R | 10R | 330R = 3.2999999999999998\n3 999 ; 1K | 1M = 999.00099900099895 ; (180K + 820K) | 1K = 999.00099900099895 ; (180R | 220R) + (1K8 | 1K8) = 999\n3 12345 ; 330R + 12K = 12330 ; 15R + 12K + 330R = 12345 ; none\n3 777777 ; 220K + 560K = 780000 ; 150K + 560K + 68K = 778000 ; (560K | 680K) + 680R + 470K = 777776.77419354836\n3 2500 ; 1K + 1K5 = 2500 ; none ; none\n3 15000 ; 6K8 + 8K2 = 15000 ; none ; none\n3 680 ; 120R + 560R = 680 ; none ; none\n3 101 ; 33R + 68R = 101 ; none ; none\n3 3.9e+06 ; 1M + 1M = 2000000 ; 1M + 1M + 1M = 3000000 ; 1M + 1M + 820K + 1M = 3820000\n3 47.5 ; 56R | 330R = 47.875647668393782 ; (33R | 2K2) + 15R = 47.512315270935957 ; (27R | 27R) + (68R | 68R) = 47.5\n3 33333 ; 330R + 33K = 33330 ; (560R | 820R) + 33K = 33332.753623188408 ; 150R + 150R + 33R + 33K = 33333\n3 1000 ; 180R + 820R = 1000 ; none ; none\n4 1234 ; 1K3 | 24K = 1233.201581027668 ; 12R + 1K2 + 22R = 1234 ; none\n4 4700 ; 2K + 2K7 = 4700 ; none ; none\n4 3.3 ; 10R | 10R = 5 ; 10R | 10R | 10R = 3.3333333333333335 ; 10R | 10R | 10R | 330R = 3.2999999999999998\n4 999 ; 1K | 1M = 999.00099900099895 ; (1K | 39K) + 24R = 999 ; none\n4 12345 ; 13K | 240K = 12332.01581027668 ; 15R + 12K + 330R = 12345 ; none\n4 777777 ; 27K + 750K = 777000 ; (47K | 68K) + 750K = 777791.30434782605 ; 27K + 750K + 27R + 750R = 777777\n4 2500 ; 1K + 1K5 = 2500 ; none ; none\n4 15000 ; 30K | 30K = 15000 ; none ; none\n4 680 ; 120R + 560R = 680 ; none ; none\n4 101 ; 33R + 68R = 101 ; none ; none\n4 3.9e+06 ; 1M + 1M = 2000000 ; 1M + 1M + 1M = 3000000 ; 1M + 1M + 910K + 1M = 3910000\n4 47.5 ; 51R | 680R = 47.441860465116278 ; (47R | 47R) + 24R = 47.5 ; none\n4 33333 ; 330R + 33K = 33330 ; 300R + 33K + 33R = 33333 ; none\n4 1000 ; 2K | 2K = 1000 ; none ; none\n";

// ---------------------------------------------------------------------------------------------- transmission lines
const sig = 1 / 1.72e-8, skin = (f) => 1 / Math.sqrt(Math.PI * f * 12.566370614e-7 * sig);
const set = (c, o) => { for (const [k, v] of Object.entries(o)) c.SetParameter(P[k], v); };
const ref = {};
for (const l of TL_REF.split("\n")) { const t = l.split(" "); if (t.length > 2 && !l.includes("'")) ref[t[0]] = Object.fromEntries(t.slice(1).map((x) => { const [k, v] = x.split("="); const [a, s] = v.split("/"); return [k, [+a, +s]]; })); }
const cmp = (n, r) => { for (const [k, [v, s]] of Object.entries(ref[n])) { const g = r.get(+k); assert.ok(g, `${n}: ${P[+k]} missing`); rel(g[0], v, 1e-11); assert.equal(g[1], s, `${n}: ${P[+k]} status`); } };

test("COAX analysis, synthesis of the outer diameter and the TE / TM modes match KiCad", () => {
  const c = new TL.COAX();
  set(c, { SIGMA: sig, SKIN_DEPTH: skin(1e9), EPSILONR: 2.1, DIELECTRIC_MODEL_SEL: 0, EPSILONR_SPEC_FREQ: 1e9, TAND: 2e-4, PHYS_DIAM_IN: 0.9e-3, PHYS_DIAM_OUT: 2.95e-3, PHYS_LEN: 1, MUR: 1, MURC: 1, FREQUENCY: 40e9, Z0: 50, ANG_L: 1.5 });
  c.Analyse(); cmp("coaxA", c.GetAnalysisResults());
  assert.equal(c.GetTEModes(), "H(1,1) "); assert.equal(c.GetTMModes(), "");
  set(c, { Z0: 50, ANG_L: 1.5 }); c.SetSynthesizeTarget(P.PHYS_DIAM_OUT); c.Synthesize(0); cmp("coaxS", c.GetSynthesisResults());
});
test("COPLANAR (CPW) and grounded CPW with the soldermask and Djordjevic-Sarkar model match KiCad", () => {
  for (const bm of [0, 1]) {
    const c = new TL.COPLANAR();
    set(c, { EPSILONR: 4.5, DIELECTRIC_MODEL_SEL: bm, EPSILONR_SPEC_FREQ: 1e9, SOLDERMASK_PRESENT: bm, SOLDERMASK_THICKNESS: 20e-6, SOLDERMASK_EPSILONR: 3.5, SOLDERMASK_TAND: 0.025, SOLDERMASK_FILLS_GAPS: 1, TAND: 0.02, SIGMA: sig, MURC: 1,
      PHYS_WIDTH: 0.3e-3, PHYS_S: 0.15e-3, H: 0.2e-3, T: 35e-6, PHYS_LEN: 0.05, FREQUENCY: 2e9, Z0: 50, ANG_L: 1, SKIN_DEPTH: skin(2e9), CPW_BACKMETAL: bm });
    c.Analyse(); cmp(bm ? "gcpwA" : "cpwA", c.GetAnalysisResults());
    set(c, { Z0: 50, ANG_L: 1 }); c.SetSynthesizeTarget(bm ? P.PHYS_S : P.PHYS_WIDTH); c.Synthesize(0); cmp(bm ? "gcpwS" : "cpwS", c.GetSynthesisResults());
  }
});
test("RECTWAVEGUIDE analysis, synthesis and the mode lists match KiCad", () => {
  const c = new TL.RECTWAVEGUIDE();
  set(c, { EPSILONR: 1, DIELECTRIC_MODEL_SEL: 0, EPSILONR_SPEC_FREQ: 1e9, TAND: 0, SIGMA: sig, MUR: 1, MURC: 1, PHYS_WIDTH: 22.86e-3, PHYS_S: 10.16e-3, PHYS_LEN: 0.1, FREQUENCY: 30e9, Z0: 500, ANG_L: 2 });
  c.Analyse(); cmp("rwgA", c.GetAnalysisResults());
  assert.equal(c.GetTEModes(), "H(0,1) H(0,2) H(1,0) H(1,1) H(2,0) H(2,1) H(3,0) H(3,1) H(4,0) "); assert.equal(c.GetTMModes(), "E(1,1) E(2,1) E(3,1) ");
  set(c, { TAND: 0.001, EPSILONR: 2.1, FREQUENCY: 10e9, Z0: 500, ANG_L: 2 }); c.Synthesize(0); cmp("rwgS", c.GetSynthesisResults());
  assert.equal(c.GetTEModes(), "H(1,0) ");
});
test("TWISTEDPAIR analysis and synthesis of the conductor diameter match KiCad", () => {
  const c = new TL.TWISTEDPAIR();
  set(c, { EPSILONR: 3, DIELECTRIC_MODEL_SEL: 1, EPSILONR_SPEC_FREQ: 1e9, TAND: 0.01, SIGMA: sig, MURC: 1, PHYS_DIAM_IN: 0.5e-3, PHYS_DIAM_OUT: 1e-3, PHYS_LEN: 2, FREQUENCY: 100e6, Z0: 100, ANG_L: 0.5, TWISTEDPAIR_TWIST: 40, TWISTEDPAIR_EPSILONR_ENV: 1, SKIN_DEPTH: skin(100e6) });
  c.Analyse(); cmp("tpA", c.GetAnalysisResults());
  set(c, { Z0: 100, ANG_L: 0.5 }); c.SetSynthesizeTarget(P.PHYS_DIAM_IN); c.Synthesize(0); cmp("tpS", c.GetSynthesisResults());
});
test("PANEL_TRANSLINE: every line type is offered in KiCad's order and analyses from its defaults", () => {
  assert.deepEqual(TP.TL_TYPE_NAMES, ["Microstrip Line", "Coupled Microstrip Line", "Stripline", "Coupled Stripline", "Coplanar wave guide", "Coplanar wave guide w/ ground plane", "Rectangular Waveguide", "Coaxial Line", "Twisted Pair"]);
  const p = new TP.TranslinePanel();
  for (let t = 0; t < TP.TL_TYPE.END; t++) {
    p.select(t); p.analyze();
    assert.ok(p.messages.some((m) => m !== ""), `${TP.TL_TYPE_NAMES[t]} shows results`);
  }
  // the radio buttons for the synthesis target only where the line type has two physical choices
  p.select(TP.TL_TYPE.COAX); assert.equal(p.radioShown, true); p.select(TP.TL_TYPE.MICROSTRIP); assert.equal(p.radioShown, false);
  // the soldermask rows for microstrip and CPW; "Mask fills gaps" only for CPW
  p.select(TP.TL_TYPE.CPW); assert.deepEqual([p.soldermaskShown, p.fillsGapsShown], [true, true]);
  p.select(TP.TL_TYPE.STRIPLINE); assert.deepEqual([p.soldermaskShown, p.fillsGapsShown], [false, false]);
  // the spec frequency is only editable with the Djordjevic-Sarkar model
  p.dielectricModel = 0; assert.equal(p.specFrequencyEnabled(), false); p.dielectricModel = 1; assert.equal(p.specFrequencyEnabled(), true);
});
test("PANEL_TRANSLINE coax: the results lines are KiCad's, with the TE / TM modes", () => {
  const p = new TP.TranslinePanel(TP.TL_TYPE.COAX);
  p.analyze();
  // COAX::show_results (transline/coax.cpp): εr eff, the losses in dB, then the modes or "none"
  assert.deepEqual(p.leftMessages.slice(0, 6), ["Effective εr:", "Conductor losses:", "Dielectric losses:", "TE-modes:", "TM-modes:", ""]);
  assert.deepEqual([p.messages[0], p.messages[3], p.messages[4]], ["4.5 ", "none", "none"]);
  assert.match(p.messages[1], /^[0-9.e+-]+ dB$/); assert.match(p.messages[2], /^[0-9.e+-]+ dB$/);
  // at 40 GHz the TE(1,1) mode propagates
  p.freq[0].value = "40"; p.analyze(); assert.match(p.messages[3], /^H\(1,1\) /);
});

// ---------------------------------------------------------------------------------------------- IEC 60664
test("IEC 60664 clearance, creepage and groove width match KiCad's calculator on a sample of cases", () => {
  const tv = [0.33, 0.5, 0.8, 1, 1.5, 2.5, 4, 6, 8, 12, 20, 0.1, 7], rms = [10, 50, 230, 400, 630, 1000, 2000, 5000, 12000], pk = [0.1, 0.5, 1, 2, 5, 10, 20], alt = [0, 2000, 2500, 5000, 25000];
  const want = new Map(IEC_REF.map(([i, g, cr, cl]) => [i, [g, cr, cl]]));
  let i = 0, checked = 0;
  for (let ins = 1; ins <= 3; ins++) for (let pd = 1; pd <= 4; pd++) for (let mg = 1; mg <= 4; mg++) for (let pcb = 0; pcb < 2; pcb++) for (const t of tv) for (const r of rms) for (const p of pk) for (const a of alt) {
    const w = want.get(i++); if (!w) continue;
    const c = new IEC.IEC60664(); c.SetPollutionDegree(pd); c.SetMaterialGroup(mg); c.SetInsulationType(ins); c.SetAltitude(a); c.SetTransientVoltage(t); c.SetPeakVoltage(p); c.SetRMSVoltage(r); c.SetPCBMaterial(!!pcb); c.Compute();
    rel(c.GetMinGrooveWidthResult(), w[0], 1e-12); rel(c.GetCreepageDistance(), w[1], 1e-12); rel(c.GetClearanceDistance(), w[2], 1e-12); checked++;
  }
  assert.equal(checked, IEC_REF.length);
});
test("IEC 60664 rated impulse withstand voltage per overvoltage category (Table F.1)", () => {
  const want = [[330, 330, 500, 1500, 2500, 4000, 6000, -1], [500, 500, 800, 2500, 4000, 6000, 8000, -1], [800, 800, 1500, 4000, 6000, 8000, 10000, -1], [1500, 1500, 2500, 6000, 8000, 12000, 15000, -1]];
  for (let ov = 1; ov <= 4; ov++) [10, 50, 51, 230, 400, 1000, 1500, 2000].forEach((v, k) => { const c = new IEC.IEC60664(); c.SetOvervoltageCategory(ov); c.SetRatedVoltage(v); assert.equal(c.GetRatedImpulseWithstandVoltage(), want[ov - 1][k]); });
});

// ---------------------------------------------------------------------------------------------- resistor calculator
test("RES_EQUIV_CALC finds KiCad's 2R / 3R / 4R solutions, names and values in all series", () => {
  const tg = [1234, 4700, 3.3, 999, 12345, 777777, 2500, 15000, 680, 101, 3900000, 47.5, 33333, 1000];
  const lines = RCALC_REF.trim().split("\n");
  let k = 0;
  for (let s = 0; s < 5; s++) for (const t of tg) {
    const exp = lines[k++].split(" ; ").slice(1);
    const c = new PM.RES_EQUIV_CALC(); c.SetSeries(s); c.NewCalc(t); c.Exclude(t); c.Exclude(t === 1234 ? 1000 : NaN); c.Exclude(NaN); c.Calculate();
    c.results.forEach((r, i) => {
      if (exp[i] === "none") { assert.equal(r, null, `E${[1, 3, 6, 12, 24][s]} ${t} #${i}`); return; }
      const [name, value] = exp[i].split(" = ");
      assert.equal(r.name, name, `E${[1, 3, 6, 12, 24][s]} ${t} #${i}`); rel(r.value, +value, 1e-15);
    });
  }
});
test("PANEL_R_CALCULATOR: the range check, the exact / <0.01 / signed approximation texts and 'Not worth using'", () => {
  assert.deepEqual(PM.resistorCalculate(2, "0.001", "", ""), { error: "Incorrect required resistance value: 0.001" });
  assert.deepEqual(PM.resistorCalculate(2, "abc", "", ""), { error: "Incorrect required resistance value: abc" });
  // 4.7 kΩ in E6: 4K7 itself is excluded; 6K8 | 15K is (4678.899 / 4700 - 1) * 100 = -0.45 %, 1K + 1K5 + 2K2 is exact
  const r = PM.resistorCalculate(2, "4.7", "", "");
  assert.deepEqual(r.rows, [["6K8 | 15K", ((6800 * 15000 / 21800) / 4700 - 1) * 100 < 0 ? "-0.45" : ""], ["1K + 1K5 + 2K2", "Exact"], ["Not worth using", ""]]);
  assert.equal(PM.strValue(4700), "4K7"); assert.equal(PM.strValue(470), "470R"); assert.equal(PM.strValue(1.5e6), "1M5");
});
test("std::sort port keeps libstdc++'s order for equal keys", () => {
  // the order introsort + the final insertion sort leave equal keys in (checked against g++ with the same input)
  const run = (n) => { const v = Array.from({ length: n }, (_, i) => ({ k: (i * 7) % 5, i })); PM.stdSort(v, (a, b) => a.k < b.k); return v.map((x) => x.i).join(","); };
  assert.equal(run(40), "10,20,25,15,30,35,5,0,33,8,28,13,3,38,23,18,31,1,36,26,21,6,16,11,39,19,4,34,9,29,14,24,12,27,32,7,17,37,2,22");
  assert.equal(run(300), "70,205,95,210,90,215,85,220,80,225,230,100,235,65,240,60,245,55,250,50,255,45,125,150,155,145,160,140,165,135,170,130,175,75,180,120,185,115,190,110,195,105,200,0,15,270,30,285,290,10,35,265,295,20,5,280,275,260,40,25,23,203,113,188,278,43,283,108,193,98,18,103,198,133,148,153,298,3,143,158,138,163,293,183,168,8,128,173,123,178,288,13,118,78,238,63,58,33,233,68,243,268,263,228,73,38,53,223,248,48,93,208,258,88,253,213,273,83,218,28,251,261,156,246,161,166,151,241,256,296,1,206,276,211,201,216,196,281,271,191,221,291,186,226,286,181,231,176,266,236,171,41,26,131,31,126,36,101,66,121,71,46,116,61,106,51,111,56,141,86,6,146,81,11,91,96,16,76,136,21,224,234,79,69,64,239,44,219,229,59,84,244,74,274,149,4,294,9,289,14,284,19,279,24,54,29,269,34,264,39,259,299,254,49,249,169,139,99,199,194,164,134,109,189,104,129,114,184,214,174,119,179,124,144,159,154,94,209,204,89,127,27,272,172,292,147,297,2,32,267,152,7,287,132,277,22,167,157,142,257,282,17,137,162,12,227,62,237,102,67,232,202,97,72,197,207,92,77,222,212,82,217,87,187,122,37,262,182,42,117,47,252,177,112,52,247,192,107,57,242");
});

// ---------------------------------------------------------------------------------------------- RF attenuators
test("ATTENUATOR_PI / _TEE / _BRIDGE / _SPLITTER follow attenuator_classes.cpp", () => {
  const a = 6, zin = 75, zout = 50, L = Math.pow(10, a / 10), A = (L + 1) / (L - 1);
  const pi = new PM.ATTENUATOR(0); pi.m_Attenuation = a; pi.m_Zin = zin; pi.m_Zout = zout; assert.equal(pi.Calculate(), true);
  const R2 = ((L - 1) / 2) * Math.sqrt(zin * zout / L);
  rel(pi.m_R2, R2, 1e-15); rel(pi.m_R1, 1 / ((A / zin) - (1 / R2)), 1e-15); rel(pi.m_R3, 1 / ((A / zout) - (1 / R2)), 1e-15);
  const tee = new PM.ATTENUATOR(1); tee.m_Zin = tee.m_Zout = 50; tee.Calculate();
  // 6 dB, 50 Ω: the well known 16.6 / 66.9 / 16.6 Ω tee
  rel(tee.m_R1, 16.614, 1e-4); rel(tee.m_R2, 66.931, 1e-4); assert.deepEqual(PM.attenuatorResults(tee).r, [PM.fmtGP(tee.m_R1), PM.fmtGP(tee.m_R2), PM.fmtGP(tee.m_R3)]);
  rel(tee.m_R2, 2 * Math.sqrt(L * 2500) / (L - 1), 1e-15); rel(tee.m_R1, 50 * A - tee.m_R2, 1e-15);
  const br = new PM.ATTENUATOR(2); br.m_Zout = 50; br.m_Zin = 999; br.Calculate();
  // the bridged tee forces Zin = Zout and uses L = 10^(a/20)
  const Lb = Math.pow(10, 6 / 20); rel(br.m_R1, 50 * (Lb - 1), 1e-15); rel(br.m_R2, 50 / (Lb - 1), 1e-15); assert.equal(br.m_Zin, 50);
  assert.deepEqual(PM.attenuatorResults(br).r[2], "");
  const sp = new PM.ATTENUATOR(3); sp.m_Zout = 75; sp.Calculate(); assert.deepEqual([sp.m_R1, sp.m_R2, sp.m_R3], [25, 25, 25]);
  assert.equal(sp.m_Attenuation_Enable, false); assert.equal(sp.m_Zin_Enable, false); assert.equal(br.m_Zin_Enable, false);
  // too little attenuation for the impedance ratio: KiCad's error message, "--" in the value fields
  const bad = new PM.ATTENUATOR(0); bad.m_Attenuation = 1; bad.m_Zin = 200; bad.m_Zout = 50; assert.equal(bad.Calculate(), false);
  const lmin = (2 * 4) - 1 + 2 * Math.sqrt(4 * 3), r = PM.attenuatorResults(bad);
  assert.equal(r.message, `<br><b>Error!</b></br><br><em>Attenuation more than ${(10 * Math.log10(lmin)).toFixed(6)} dB</em></br>`);
  assert.deepEqual(r.r, ["--", "--", "--"]);
  assert.equal(PM.ATTENUATOR_NAMES.join("|"), "Pi|Tee|Bridged tee|Resistive splitter");
});

// ---------------------------------------------------------------------------------------------- regulators
const regF = (o = {}) => Object.assign({ resTol: "1", r1Typ: "0.240", r2Typ: "0.720", vrefMin: "1.20", vrefTyp: "1.25", vrefMax: "1.30", voutTyp: "5", iadjTyp: "50", iadjMax: "100" }, o);
test("RegulatorsSolve: 3 terminal regulator, Vout from R1 and R2, as panel_regulator.cpp rounds and prints it", () => {
  const r = PM.regulatorsSolve(regF(), 2, 1).out;
  const r1 = 240, r2 = 720, tol = 0.01, iadj = 50e-6, iadjmax = 100e-6;
  const vout = 1.25 * (r1 + r2) / r1 + r2 * iadj;
  const vmin = 1.20 * (r1 * 1.01 + r2 * 0.99) / (r1 * 1.01) + r2 * 0.99 * iadj, vmax = 1.30 * (r1 * 0.99 + r2 * 1.01) / (r1 * 0.99) + r2 * 1.01 * iadjmax;
  const g = (v, p = 0.001) => PM.fmtGP(Math.round(v / p) * p);
  assert.deepEqual(r.vout, [g(vmin), g(vout), g(vmax)]);
  assert.deepEqual(r.r1, [g(r1 * (1 - tol) / 1000), g(r1 / 1000), g(r1 * (1 + tol) / 1000)]);
  assert.equal(r.tolMin, g((vmin - vout) / vout * 100, 0.01)); assert.equal(r.tolMax, g((vmax - vout) / vmax * 100, 0.01));
  assert.equal(r.comment, `${g(vout, 0.01)}V [${g(vmin, 0.01)}V ... ${g(vmax, 0.01)}V]`);
  assert.equal(r.vout[1], "5.036");
});
test("RegulatorsSolve: standard regulator R1 and R2 solving and every message", () => {
  const r = PM.regulatorsSolve(regF({ r2Typ: "1" }), 0, 0).out;
  assert.equal(r.r1[1], PM.fmtGP(Math.round(((5 / 1.25 - 1) * 1000) / 1000 / 0.001) * 0.001));
  const r2 = PM.regulatorsSolve(regF({ r1Typ: "3" }), 1, 0).out;
  assert.equal(r2.r2[1], PM.fmtGP(Math.round((3000 / (5 / 1.25 - 1)) / 1000 / 0.001) * 0.001));
  assert.equal(PM.regulatorsSolve(regF({ voutTyp: "1" }), 0, 1).message, "Vout must be greater than Vref");
  assert.equal(PM.regulatorsSolve(regF({ vrefMin: "0" }), 2, 1).message, "Vref set to 0 !");
  assert.equal(PM.regulatorsSolve(regF({ vrefMin: "1.3", vrefMax: "1.2" }), 2, 1).message, "Vref must VrefMin < VrefTyp < VrefMax");
  assert.equal(PM.regulatorsSolve(regF({ r2Typ: "0" }), 0, 1).message, "Incorrect value for R1 R2");
  assert.equal(PM.regulatorsSolve(regF({ iadjTyp: "200" }), 2, 1).message, "Iadj must IadjTyp < IadjMax");
});
test("Regulator list: StrNumCmp order, .pcbcalc writer and reader (with the legacy reg_vref / reg_iadj)", () => {
  const L = new PM.REGULATOR_LIST();
  for (const n of ["LM317", "lm1117", "LM7805", "LM78L05"]) L.Add({ m_Name: n, m_VrefMin: 1.2, m_VrefTyp: 1.25, m_VrefMax: 1.3, m_Type: n === "LM317" ? 1 : 0, m_IadjTyp: n === "LM317" ? 50 : 0, m_IadjMax: n === "LM317" ? 100 : 0 });
  // numbers compare as numbers: LM78L05 (78) < LM317 < LM1117 < LM7805
  assert.deepEqual(L.GetRegList(), ["LM78L05", "LM317", "lm1117", "LM7805"]);
  assert.ok(PM.strNumCmpNoCase("LM317", "lm1117") < 0 && PM.strNumCmpNoCase("LM1117", "LM7805") < 0);
  assert.equal(L.GetReg("lm317").m_Name, "LM317");
  const text = PM.writeRegulatorFile(L, "2024-01-01T00:00:00", "pcb_calculator");
  assert.ok(text.startsWith('(datafile\n  (version 2)\n    (date "2024-01-01T00:00:00")\n      (tool "pcb_calculator")\n        (regulators\n          (regulator "LM78L05"\n            (reg_vref_min 1.2)\n'), text);
  assert.ok(text.includes('(regulator "LM317"\n            (reg_vref_min 1.2)\n            (reg_vref_typ 1.25)\n            (reg_vref_max 1.3)\n            (reg_iadj_typ 50)\n            (reg_iadj_max 100)\n            (reg_type 3terminal)\n'));
  assert.ok(text.endsWith("        )\n      )\n    )\n  )\n)\n"), JSON.stringify(text.slice(-40)));
  const back = new PM.REGULATOR_LIST(); PM.parseRegulatorFile(text, back); assert.deepEqual(back.m_List, L.m_List);
  const legacy = new PM.REGULATOR_LIST(); PM.parseRegulatorFile('(datafile (version 1) (regulators (regulator "X" (reg_vref 1.25) (reg_iadj 50) (reg_type 3TERMINAL))))', legacy);
  assert.deepEqual(legacy.m_List[0], { m_Name: "X", m_VrefMin: 1.25, m_VrefTyp: 1.25, m_VrefMax: 1.25, m_Type: 1, m_IadjTyp: 50, m_IadjMax: 50 });
  assert.throws(() => PM.parseRegulatorFile('(datafile (regulators (regulator "Y" (bogus 1))))', new PM.REGULATOR_LIST()));
  // DIALOG_REGULATOR_FORM::TransferDataFromWindow
  assert.equal(PM.regulatorFormValid("A", ["1.2", "1.25", "1.3"], 0, ["", ""]), true);
  assert.equal(PM.regulatorFormValid("", ["1.2", "1.25", "1.3"], 0, ["", ""]), false);
  assert.equal(PM.regulatorFormValid("A", ["0.05", "1.25", "1.3"], 0, ["", ""]), false);
  assert.equal(PM.regulatorFormValid("A", ["1.2", "1.25", "1.3"], 1, ["50", "0.5"]), false);
  assert.equal(PM.regulatorFormValid("A", ["1.2", "1.25", "1.3"], 1, ["50", "100"]), true);
});

// ---------------------------------------------------------------------------------------------- cable size
test("PANEL_CABLE_SIZE updateAll at its defaults and from each typed field", () => {
  const c = new PM.CableSize();
  const r = 0.0005, area = Math.PI * r * r, rho = 1.72e-8;
  rel(c.area, area, 1e-15); rel(c.linearResistance, rho / area, 1e-15); rel(c.maxFrequency, rho / (Math.PI * r * r * 1.256637e-6), 1e-15);
  rel(c.ampacity, area / (1 / 3 / 1e6), 1e-15); rel(c.resistanceDc, rho / area, 1e-15); rel(c.voltageDrop, rho / area, 1e-15); rel(c.dissipatedPower, rho / area, 1e-15);
  c.conductorTemperature = 70; c.updateAll(c.diameter / 2); rel(c.resistivity, 1.72e-8 * (1 + 3.93e-3 * 50), 1e-15);
  // the radius each field asks for gives that field's value back
  c.updateAll(c.radiusFromArea(2.5)); rel(c.area * 1e6, 2.5, 1e-12);
  c.updateAll(c.radiusFromAmpacity(10)); rel(c.ampacity, 10, 1e-12);
  c.updateAll(c.radiusFromLinRes(0.01)); rel(c.linearResistance, 0.01, 1e-12);
  c.updateAll(c.radiusFromFrequency(1e6)); rel(c.maxFrequency, 1e6, 1e-12);
  c.current = 2; c.length = 3; c.updateAll(c.radiusFromVDrop(150, 1e3)); rel(c.voltageDrop * 1e3, 150, 1e-12);
  c.updateAll(c.radiusFromPower(500, 1e3)); rel(c.dissipatedPower * 1e3, 500, 1e-12);
  assert.equal(PM.CABLE_SIZES.length, 34); assert.deepEqual(PM.CABLE_SIZES[0], ["AWG0000", 0.005842]); assert.deepEqual(PM.CABLE_SIZES[33], ["AWG30", 0.000127]);
});

// ---------------------------------------------------------------------------------------------- galvanic corrosion, spacing, E-series
test("PANEL_GALVANIC_CORROSION::fillTable cell texts and colours", () => {
  const E = PM.CORROSION_ENTRIES; assert.equal(E.length, 39);
  const au = E.find((e) => e[1] === "Au")[2], mg = E.find((e) => e[1] === "Mg")[2], cu = 0;
  assert.deepEqual(PM.corrosionCell(cu, cu, 0), { text: "0", bg: [193, 231, 255], fg: [0, 0, 0] });
  // Au - Mg = -1.82 V: t = KiROUND(182.18) = 182
  const c = PM.corrosionCell(au, mg, 0), t = Math.round(Math.abs((au - mg) * 99));
  assert.deepEqual(c, { text: "-1820", bg: [255 - t, 222 - t, 199 - t], fg: (0.2126 * (255 - t) + 0.7152 * (222 - t) + 0.0722 * (199 - t)) < 140 ? [255, 255, 255] : [0, 0, 0] });
  const d = PM.corrosionCell(mg, au, 0), t2 = t;
  assert.deepEqual(d.bg, [226 - t2, 226 - t2, 246 - t2]); assert.equal(d.text, "1820");
  // under the threshold: the plain colour
  assert.deepEqual(PM.corrosionCell(0.15, 0.08, 100).bg, [122, 166, 194]);
});
test("PANEL_ELECTRICAL_SPACING_IPC2221: 500 V floor and the > 500 V row", () => {
  let r = PM.ipc2221Table("100", 1e-3); assert.equal(r.voltage, "500"); assert.deepEqual(r.cells[9], r.cells[8]);
  r = PM.ipc2221Table("600", 1e-3);
  assert.equal(r.cells[9][0], PM.fmtGP((0.25 * 1e-3 + 0.0025 * 1e-3 * 100) / 1e-3)); assert.equal(r.cells[9][0], "0.5");
  assert.equal(r.cells[0][0], "0.05"); assert.equal(r.cells[8][2], "12.5");
  r = PM.ipc2221Table("500", 2.54e-5); assert.equal(r.cells[0][0], PM.fmtGP(0.05e-3 / 2.54e-5));
  assert.equal(PM.IPC2221_ROWS[9], " > 500 V");
});
test("PANEL_ESERIES_DISPLAY grids: KiCad's integer values in merged cells", () => {
  const g = PM.eSeriesGrid112();
  assert.deepEqual(g[0].map((c) => c && c.text), ["100", "100", "100", "100"]); assert.equal(g[0][0].span, 12); assert.equal(g[0][1].span, 4);
  assert.deepEqual(g[1].map((c) => (c === null ? null : c && c.text)), [null, null, null, "120"]);
  assert.equal(g[4][1].text, "220"); assert.equal(g[8][1].text, "470"); assert.equal(g[2][2].text, "150");
  const g2 = PM.eSeriesGrid2496();
  assert.equal(g2.length, 24); assert.equal(g2[0].length, 15);
  assert.deepEqual([g2[0][0].text, g2[0][1].text, g2[0][2].text, g2[1][2].text], ["100", "100", "100", "102"]);
  assert.equal(g2[0][4].text, "180"); assert.equal(g2[0][4].span, 4); assert.equal(g2[23][14].text, "976");
  assert.equal(g2[0][3], undefined);
});

// ---------------------------------------------------------------------------------------------- formatting, fusing, help
test("fmtG / fmtGP follow printf %g (exponent below 1e-4 and from 1e6)", () => {
  assert.equal(M.fmtG(1.72e-8), "1.72e-08"); assert.equal(M.fmtG(0.0001), "0.0001"); assert.equal(M.fmtG(0.00001234), "1.234e-05");
  assert.equal(M.fmtG(123456), "123456"); assert.equal(M.fmtG(1234567), "1.23457e+06"); assert.equal(M.fmtG(NaN), "nan"); assert.equal(M.fmtG(-Infinity), "-inf");
  assert.equal(PM.fmtGP(1.23456, 3), "1.23"); assert.equal(PM.fmtGP(0.5), "0.5"); assert.equal(PM.fmtF(0.1), "0.100000");
  assert.equal(PM.doubleFromString("1,5"), 1.5); assert.ok(Number.isNaN(PM.doubleFromString("x")));
  assert.equal(PM.wxToDouble("1.5"), 1.5); assert.equal(PM.wxToDouble("1.5x"), null); assert.equal(PM.wxToDouble(""), null);
});
test("PANEL_FUSING_CURRENT: every field must be valid, the note is worked out regardless", () => {
  const base = { ambient: 25, melting: 1084, width: 0.1e-3, thickness: 35e-6, current: 10, time: 0.01 };
  const r = M.fusingCurrent(base, "width");
  const Ta = 25, Tm = 1084, ABS = -273.15, cp = 385, dens = 8940;
  const coeff = dens * ((Tm - Ta) * cp + 205350) / (((((Ta - ABS - 293) * 0.00393 + 1) * 1.72e-8) + (((Tm - ABS - 293) * 0.00393 + 1) * 1.72e-8)) / 2);
  rel(r.value, 10 / Math.sqrt(coeff / 0.01) / 35e-6, 1e-15);
  // the solved field is checked too: "Error" stays "Error"
  assert.ok(Number.isNaN(M.fusingCurrent({ ...base, width: NaN }, "width").value));
  assert.ok(Number.isNaN(M.fusingCurrent({ ...base, ambient: 2000 }, "current").value));
  assert.equal(M.fusingCurrent({ ...base, time: 100 }, "current").longTime, true);
  assert.equal(M.fusingCurrent({ ...base, time: 0.001 }, "current").longTime, false);
});
test("help texts are KiCad's markdown through ConvertMarkdown2Html (generated by scripts/gen_help_html.py)", () => {
  for (const k of ["r_calculator_help", "iec60664_help", "tracks_width_versus_current_formula", "fusing_current_help", "galvanic_corrosion_help", "eseries_display_help", "pi_formula", "tee_formula", "bridget_tee_formula", "splitter_formula"]) assert.ok(H.CALC_HELP_HTML[k] && H.CALC_HELP_HTML[k].length > 100, k);
  // sundown passes the formula files' inline HTML through
  assert.ok(H.CALC_HELP_HTML.tee_formula.includes("<sub>in</sub>"), H.CALC_HELP_HTML.tee_formula);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
