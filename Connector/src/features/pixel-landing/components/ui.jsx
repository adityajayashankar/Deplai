import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import gsap from "gsap";
import { ScrollTrigger } from "gsap/ScrollTrigger";
import { MotionPathPlugin } from "gsap/MotionPathPlugin";
import { ScrollToPlugin } from "gsap/ScrollToPlugin";

gsap.registerPlugin(ScrollTrigger, MotionPathPlugin, ScrollToPlugin);

export { gsap, ScrollTrigger };

/* Vertical scroll spent easing one scene aside. The arriving scene's
   opening beats play during this slide, then the rest plays once it is centered. */
const SCENE_SLIDE = 0.85;
const SCENE_INTRO = 0.34;

const VoyageContext = createContext(null);
let voyageController = null;

function holdUnits(end) {
    const match = /(\d+(?:\.\d+)?)%/.exec(String(end || ""));
    return Math.max(0.8, (match ? Number(match[1]) : 200) / 100);
}

function sceneWidth(pin) {
    return Math.round(pin.clientWidth || window.innerWidth || 1);
}

export function useReducedMotion() {
    const [reduced, setReduced] = useState(false);
    useEffect(() => {
        const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
        const fn = () => setReduced(mq.matches);
        fn();
        mq.addEventListener("change", fn);
        return () => mq.removeEventListener("change", fn);
    }, []);
    return reduced;
}

/* Fixed 1600x900 world space, scaled to cover the viewport.
   All scene art is authored in these coordinates so GSAP px
   animations line up on every screen size. */
export function World({ children, className = "" }) {
    const ref = useRef(null);
    useEffect(() => {
        const el = ref.current;
        const fit = () => {
            const s = Math.max(window.innerWidth / 1600, window.innerHeight / 900);
            el.style.transform = `translate(-50%,-50%) scale(${s})`;
        };
        fit();
        window.addEventListener("resize", fit);
        return () => window.removeEventListener("resize", fit);
    }, []);
    return (
        <div ref={ref} className={`dl-world ${className}`} aria-hidden="true">
            <div className="dl-pan">{children}</div>
        </div>
    );
}

/* Glide to a scene. The voyage maps that label onto the vertical scroll
   that drives the horizontal track. */
export function scrollToScene(id) {
    if (voyageController) {
        voyageController.scrollTo(id);
        return;
    }
    const el = document.getElementById(id);
    if (!el) return;
    const top = el.getBoundingClientRect().top + window.scrollY;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
        window.scrollTo({ top, behavior: "auto" });
        return;
    }
    const dist = Math.abs(top - window.scrollY);
    gsap.to(window, {
        scrollTo: { y: top, autoKill: true },
        duration: Math.min(1.7, Math.max(0.65, dist / 2400)),
        ease: "power2.inOut",
    });
}

export function useScene(ref, reduced, end, build) {
    const buildRef = useRef(build);
    const voyage = useContext(VoyageContext);
    useLayoutEffect(() => {
        buildRef.current = build;
    }, [build]);
    useLayoutEffect(() => {
        if (reduced) return undefined;
        const el = ref.current;
        if (!el) return undefined;
        if (voyage) {
            return voyage.register({
                id: el.id,
                el,
                end,
                build: (tl, root) => buildRef.current(tl, root),
            });
        }
        const ctx = gsap.context(() => {
            const tl = gsap.timeline({
                defaults: { ease: "none" },
                scrollTrigger: {
                    trigger: el,
                    start: "top top",
                    end,
                    scrub: 0.6,
                    pin: true,
                    anticipatePin: 1,
                },
            });
            buildRef.current(tl, el);
        }, el);
        return () => ctx.revert();
    }, [reduced, ref, end, voyage]);
}

/* Vertical scrolling pins the viewport and eases the scenes sideways.
   Each arrival fades in while the scene is still sliding into place. */
export function HorizontalVoyage({ children, reduced = false, onActive }) {
    const pinRef = useRef(null);
    const trackRef = useRef(null);
    const registry = useRef(new Map());
    const onActiveRef = useRef(onActive);
    useLayoutEffect(() => {
        onActiveRef.current = onActive;
    }, [onActive]);

    const api = useMemo(
        () => ({
            register(scene) {
                if (!scene.id) return undefined;
                registry.current.set(scene.id, scene);
                return () => registry.current.delete(scene.id);
            },
        }),
        [],
    );

    useLayoutEffect(() => {
        if (reduced) return undefined;
        let stop;
        let raf = 0;
        const boot = () => {
            stop?.();
            stop = mountVoyage();
        };
        boot();
        // Scene registration runs in child layout effects. If this effect
        // ran first, try once more after those registrations.
        if (!stop) raf = requestAnimationFrame(boot);
        return () => {
            cancelAnimationFrame(raf);
            stop?.();
        };

        function mountVoyage() {
            const pin = pinRef.current;
            const track = trackRef.current;
            if (!pin || !track) return undefined;

            const scenes = [...registry.current.values()].filter((scene) => scene.el?.isConnected);
            if (!scenes.length) return undefined;

            const applyWidths = () => {
                pin.style.setProperty("--dl-scene-w", `${sceneWidth(pin)}px`);
            };

            let lastId = "";
            const syncActive = () => {
                const width = sceneWidth(pin);
                const x = Math.abs(Number(gsap.getProperty(track, "x")) || 0);
                const index = Math.min(scenes.length - 1, Math.max(0, Math.round(x / width)));
                const id = scenes[index].id;
                if (id && id !== lastId) {
                    lastId = id;
                    onActiveRef.current?.(id);
                }
            };

            ScrollTrigger.addEventListener("refreshInit", applyWidths);
            applyWidths();

            const inners = [];
            const ctx = gsap.context(() => {
                const master = gsap.timeline({ paused: true, defaults: { ease: "none" } });
                let clock = 0;

                scenes.forEach((scene, index) => {
                    const sceneTl = gsap.timeline({ paused: true, defaults: { ease: "none" } });
                    inners.push(gsap.context(() => scene.build(sceneTl, scene.el), scene.el));
                    sceneTl.time(0);
                    const natural = Math.max(sceneTl.duration(), 0.001);
                    const intro = Math.min(SCENE_INTRO, natural * 0.22);
                    const hold = holdUnits(scene.end);

                    if (index > 0) {
                        const slideStart = clock;
                        const arrival = { p: 0 };
                        master.fromTo(
                            track,
                            { x: () => -(index - 1) * sceneWidth(pin) },
                            {
                                x: () => -index * sceneWidth(pin),
                                duration: SCENE_SLIDE,
                                ease: "none",
                                force3d: true,
                                immediateRender: false,
                            },
                            slideStart,
                        );
                        // Play only the opening beats while the scene is sliding in.
                        master.to(arrival, {
                            p: 1,
                            duration: SCENE_SLIDE,
                            ease: "none",
                            onUpdate: () => sceneTl.time(intro * arrival.p),
                        }, slideStart);
                        clock = slideStart + SCENE_SLIDE;
                    }

                    const rest = { p: 0 };
                    const restFrom = index === 0 ? 0 : intro;
                    master.addLabel(scene.id, clock);
                    master.to(rest, {
                        p: 1,
                        duration: hold,
                        ease: "none",
                        onUpdate: () => sceneTl.time(restFrom + (natural - restFrom) * rest.p),
                    }, clock);
                    clock += hold;
                });
                master.to({}, { duration: 0.2 }, clock);

                const trigger = ScrollTrigger.create({
                    id: "dl-voyage",
                    animation: master,
                    trigger: pin,
                    start: "top top",
                    end: () => `+=${Math.round(master.duration() * window.innerHeight)}`,
                    pin: true,
                    scrub: true,
                    anticipatePin: 0,
                    invalidateOnRefresh: true,
                    onUpdate: syncActive,
                });

                voyageController = {
                    scrollTo(id) {
                        const label = master.labels[id];
                        if (label == null || !master.duration()) return;
                        const y = trigger.start + (trigger.end - trigger.start) * (label / master.duration());
                        const dist = Math.abs(y - window.scrollY);
                        gsap.to(window, {
                            scrollTo: { y, autoKill: true },
                            duration: Math.min(1.7, Math.max(0.7, dist / 2400)),
                            ease: "power2.inOut",
                        });
                    },
                };
            }, pin);

            syncActive();

            return () => {
                ScrollTrigger.removeEventListener("refreshInit", applyWidths);
                voyageController = null;
                gsap.killTweensOf(window);
                inners.forEach((inner) => inner.revert());
                ctx.revert();
                pin.style.removeProperty("--dl-scene-w");
            };
        }
    }, [reduced]);

    return (
        <VoyageContext.Provider value={reduced ? null : api}>
            <div className="dl-voyage" ref={pinRef}>
                <div className="dl-voyage-track" ref={trackRef}>
                    {children}
                </div>
            </div>
        </VoyageContext.Provider>
    );
}
