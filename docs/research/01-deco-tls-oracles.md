# Research notes 01: DECO, decentralized oracles for TLS

Notes by paraphrase only. No copy of the paper is stored in this repo. The owner holds the PDFs and can re-supply them.
Citation convention: **CCS p.N** = PDF page N of the 20-page CCS'20 file (ACM page number = 1918 + N).
**Ext p.N** = PDF page N of the 161-page arXiv HTML print. Section numbers (§) are the same in both versions.
"Popper inference" marks my own reasoning, which the paper does not state.

## 1. Bibliographic block

| Field | Value |
|---|---|
| Title | DECO: Liberating Web Data Using Decentralized Oracles for TLS |
| Authors | Fan Zhang, Deepak Maram, Harjasleen Malvai, Steven Goldfeder, Ari Juels (Cornell Tech / Cornell University; IC3 affiliation footnote, CCS p.1) |
| Year / venue | 2020. Proceedings of the 2020 ACM SIGSAC Conference on Computer and Communications Security (CCS '20), Nov 9-13 2020, virtual event. Session 6D: Web Security. ACM pp. 1919-1938 (20 pages) |
| Identifiers | DOI 10.1145/3372297.3417239 and ISBN 978-1-4503-7089-9/20/11 (both printed CCS p.1). arXiv 1909.00938 (header of the print; "View original on arXiv" link to arxiv.org/abs/1909.00938, Ext p.161) |
| Versions supplied | (1) CCS'20 camera-ready PDF, 20 pages. (2) Browser print of the arXiv/ar5iv HTML extended version, whose banner says it was updated on August 2, 2024 (Ext p.1), 161 pages, printed 2026-12-15 21:21 local per the page header |
| Access date | 2026-12-16 |
| How supplied | Owner uploaded both PDFs into the chat session on 2026-12-16 and said they can be re-supplied at any time |
| Copyright | (c) 2020 ACM; the notice on CCS p.1 grants copying for personal or classroom use only, not for profit or commercial advantage. Licence of the arXiv listing is not visible in the print (unverified). Do not commit the PDFs |
| Funding / conflict note | NSF CNS-1514163, CNS-1564102, CNS-1704615, CNS-1933655; ARO W911NF16-1-0145. Ari Juels discloses being a technical advisor to Chainlink Smartcontract LLC and Soluna (CCS p.12; Ext p.65). Relevant when reading the "decentralized oracle network" framing |

## 2. Coverage statement

**CCS'20 (20 pages): read in full, every page viewed as an image.** Pages 1-10 and 11-20 were read in two calls.
This includes all appendices (A protocol details, B GCM, C extensions, D proofs, E application details, F grammars).
The reference list (CCS p.13-14) was read for titles only, not analysed.

**Extended version (161 pages): partially viewed, rest mapped by text layer.**
- Viewed as images: Ext p.1-40 (cover, §1 to §4.2, then blank frames), Ext p.48-65 (end of §4, §5-§10, start of references).
- Blank frames: Ext p.10-17 (Figure 1 box) and p.32-47 (Figure 4 box) are empty rectangles with no content, a browser-print rendering failure; I viewed p.10-17 and p.32-40 and confirmed this, and p.41-47 show 0 characters in the text layer. Ext p.75-120 and p.123-145 are also near-empty (0-100 characters of text per page; presumably Figures 6-9 and long protocol boxes); I did not view each of those pages. Consequence: **Figures 1, 4, 6, 7, 8, 9 are legible only in the CCS version** (CCS p.4, 7, 14, 15).
- Not viewed as images: Ext p.66-74 (references), p.121-122 and p.146-161 (App A.2, B, C, D, E, F). For these I extracted the text layer with pdftotext and compared it sentence by sentence against the CCS version, which I had viewed. Flagged differences were layout artefacts (two-column interleaving, math glyphs) except the items listed in §4.13 below. The comparison is a heuristic, not a proof of identity.
- Appendix headings in the extended version are A.1, A.2, B.1-B.3, C.1-C.4, D, E, F.1-F.5, the same as CCS.

Not done: no independent check of any proof; no running of any code; no external web sources used for these notes.

## 3. Summary

DECO lets a user (prover P) convince a verifier V that some data came from an unmodified TLS server S, and optionally that the data satisfies a predicate, without revealing the rest of the session and without server cooperation or trusted hardware. TLS record keys are shared by client and server, so a client can normally forge any transcript. DECO fixes this with a three-party handshake in which P and V hold secret shares of the session MAC key and P learns only her share until after she has committed to the ciphertext transcript. P then proves statements about the committed plaintext in zero knowledge, using record-structure tricks (selective opening) and a two-stage parsing scheme that gives context integrity (a revealed substring sits in the place the verifier expects). Security is argued in the UC framework against a static malicious P or V, with an honest server, for TLS 1.2 CBC-HMAC in a one-round setting; the proof is a sketch. The 2020 evaluation reports 0.37 s LAN / 2.85 s WAN online time for the handshake, about 0.13 s per record for HMAC queries on LAN, and 3.7 to 13 s of libsnark proving for three demo applications with constant-size proofs. The crucial structural fact for on-chain use: V is an interactive, online participant, so a smart contract must trust one or more oracle nodes acting as V.

## 4. Detailed notes

### 4.1 Problem and ideal functionality (CCS p.2-4, §1.1, §3.1-3.2)
- Gap: TLS authenticates the channel to the client only; nobody else can check that data really came from S, so data is "locked in" at its origin (CCS p.1, p.2 §1).
- Server-side fixes (server signs content, TLS-N-style extension, HTTP signing) need server cooperation. The authors say these (a) break legacy compatibility and (b) give servers sole discretion over what can be exported, including censoring export (CCS p.1; p.12 §9).
- Entities: prover P (holds secret theta_s, e.g. a password or API key), verifier V (holds a query template Query and a statement Stmt), server S.
- F_Oracle (Fig. 1, CCS p.4): V sends (Query, Stmt) to P; P replies "ok" plus theta_s; the functionality builds Q = Query(theta_s), obtains R from S, then gives P the pair (Q, R) and gives V the bit Stmt(R) together with the server identity. The network adversary learns only the lengths |Q| and |R| because TLS is not length-hiding.
- **Honest-server premise built into the functionality**: the paper says "We assume an honest server, so R is the ground truth." (CCS p.4, §3.2).
- Definition 3.1 (CCS p.4): a decentralized oracle for TLS is a three-party protocol that realizes F_Oracle and in which the server runs only standard TLS, optionally with an application-layer protocol.
- Required properties (CCS p.4, §3.2), each to hold when either P or V is corrupted:
  - Prover-integrity: a malicious P cannot forge provenance, nor make S accept bad queries or answer wrongly. If V outputs (b, S), then P really sent Q = Query(theta_s) and got R = S(Q) with b = Stmt(R).
  - Verifier-integrity: a malicious V cannot make P receive an incorrect response.
  - Privacy: a malicious V learns only the public items (Query, S) and the value Stmt(R).
- P and V must agree beforehand on a sensible query (idempotent for most applications) and a statement matching the application protocol (CCS p.4).

### 4.2 Trust and adversary model (CCS p.3-4, §3.1; p.17 App C.4, D; p.12 §8)
- Adversary: static and malicious, controlling the network and corrupting P or V (CCS p.4). S is assumed honest throughout the proof (CCS p.17, App D).
- The paper analyses corruption of **either** P **or** V. It does not analyse collusion of P and V (no mention in either version; text search for "collud" returned nothing). Popper inference: with both colluding, V can hand over its key share early and P can forge a transcript, so provenance fails.
- Smart contracts cannot take part in 2PC, so they must rely on oracle nodes to act as V (CCS p.3, §3.1). The authors envision a network of independently run oracles in the style of Chainlink (their ref [39]) and say contracts can hedge integrity failure by querying several oracles and requiring majority agreement (CCS p.4).
- Quote: "oracles running DECO are trusted only for integrity, not for privacy" (CCS p.4, §3.1). Privacy of the prover's data holds even if all oracles are malicious.
- The oracle sees which websites and types of data a user accesses, and so can refuse or gate requests, for example to avoid copyright liability (CCS p.12, §8).
- The paper itself notes that attestations built on wrong or subverted source data carry legal and correctness risk; it points to using multiple data sources as the remedy, not to anything DECO does (CCS p.12, §8).

### 4.3 Protocol (CCS p.4-8, §3.3-4.3; Fig. 4, Fig. 6; App A)
- **Strawman and why it fails (§3.3, CCS p.4):** P proves in zero knowledge that every ciphertext record decrypts to a plaintext with a valid MAC and satisfies the statement. Fails because P holds the session keys and can encrypt and MAC arbitrary invented messages; the transcript's authenticity is not ensured. It is also very costly.
- **Core idea (§3.4, CCS p.5):** withhold the MAC key from P until after P commits to the ciphertexts. With the MAC key unknown, P cannot forge or tamper, so unforgeability of the commitment reduces to unforgeability of TLS's MAC scheme.
- Three phases (Fig. 2, CCS p.5): three-party handshake, query execution, proof generation.
- **Three-party handshake, 3P-HS (§4.1, CCS p.6-7; Fig. 6, CCS p.14):**
  - Key exchange: P and V jointly play the TLS client. V contributes a secret that is folded into the ECDHE public key P sends to S, so S computes Z while P and V each hold an additive share (Z_P, Z_V); neither knows Z alone.
  - Key derivation: P and V need the TLS-PRF over Z in 2PC. Doing elliptic-curve point addition in a boolean circuit would cost over 900,000 AND gates (CCS p.6), so they run **ECtF**, a share-conversion from EC-point shares to field-element shares of the x-coordinate, built on multiplicative-to-additive (MtA) conversion with a Paillier-based construction; communication is 8 ciphertexts (CCS p.7; Fig. 7, CCS p.15).
  - A hand-optimized TLS handshake circuit then has total AND complexity 779,213 (CCS p.7; also in §7.1, CCS p.11).
  - Output for CBC-HMAC: P gets the encryption key and a MAC key share, V gets the other MAC key share, S ends with the sum (CCS p.5, p.14).
  - V checks the certificate chain and the server's signature (CCS p.14 Fig. 6). P samples the client nonce r_c (CCS p.14).
- **Query execution (§4.2, CCS p.7; App B.2, CCS p.15):**
  - Session keys are shared, so P and V run a 2PC to build each TLS record encrypting the query. The paper's one-round focus: P sends all queries before seeing any response; multi-round is deferred to App C.3.
  - 2PC-HMAC trick: after 3P-HS, P and V compute and reveal to P the SHA-256 compression state s0 = f(IV, kMAC xor ipad). P then computes the inner hash locally from s0, and only the outer hash is done in 2PC, a few blocks regardless of query length, instead of up to 256 SHA-2 blocks per record with generic 2PC (CCS p.7).
  - 2PC-GCM: P and V precompute shares of the powers of the GHASH key, so the per-record tag needs only one 2PC-AES evaluation (App B.2, CCS p.15). GCM costs more than CBC-HMAC because it also does 2PC-AES on the data (CCS p.7).
  - V must never answer the same IV twice or P learns the GHASH key h (CCS p.15 App B.2).
- **Commit and verify, proof generation (§4.3, Fig. 4, CCS p.7-8):** P sends (query ciphertext, response ciphertext, her MAC key share) to V as a commitment; V then reveals its MAC key share; P checks the MAC tags and decrypts. P then sends a "prove" request to an idealised ZK functionality F_ZK. V accepts only if the relation holds: ciphertexts are CBC-HMAC encryptions of Q and R under the keys, Query(theta_s) = Q, and Stmt(R) = b.
- **GCM variant (§4.3 end, CCS p.8):** GCM is not key-committing (one can find a second key that decrypts the same ciphertext to a different valid plaintext, ref [42]). So P must also commit to her key share before V reveals its share, and prove the session keys match that commitment.

### 4.4 Selective opening (CCS p.8, §5.1; App A.2 CCS p.14; App B.3 CCS p.16)
- Two modes: Reveal (show chosen chunks, hide the rest) and Redact (show everything except chosen chunks). Granularity depends on cipher suite (CCS p.8; summary at Ext p.52).
- CBC-HMAC (TLS is MAC-then-encrypt): a record holds up to 1024 AES blocks of data plus 3 blocks of MAC tag.
  - Reveal a whole record: only 3 AES evaluations in ZK, because P proves just the final tag blocks encrypt correctly and discloses the plaintext; V checks the MAC itself. Security leans on collision resistance of the MAC hash.
  - Redact a block: if the neighbouring SHA-256 states can safely be revealed (block has high entropy) the cost is 1 SHA-256 compression in ZK. If not, P redacts a prefix or suffix of the record at a cost of 256 minus i SHA-2 compressions, where i is the block index (CCS p.8, p.14).
- GCM: reveal a block with 3 AES plus 1 SHA-2 in ZK; a full record 514 AES plus 1 SHA-2; a record except one block 513 AES plus 1 SHA-2 (App B.3, CCS p.16).
- The intro says a naive record proof needs 1024 AES invocations while §5.1.1 says up to 1027 (CCS p.2 vs p.8). Minor inconsistency in the paper.

### 4.5 Context integrity and two-stage parsing (CCS p.5-6, p.8-10, §3.4.3, §5.2; App F)
- Problem: a revealed substring's meaning depends on where it sits. Example attack (CCS p.5): the prover with a low balance posts a message containing a fake balance string to support, then reveals that string when it echoes back in the same TLS session (a reflection attack). Ad-hoc sanitization such as truncating the transcript is described as fragile (CCS p.5-6).
- Definition 5.1 (CCS p.9): context function CTX_G(S, R, R_open) is true when R_open is the yield of a subtree of the parse tree of R reached by a permissible path in S. Requires an **unambiguous** grammar G known to both P and V; JSON and HTML are the intended cases.
- Two-stage parsing (§5.2.2, CCS p.9): P parses the response locally (stage 1) and extracts a short string R' = Trans(R). In zero knowledge (stage 2) P proves that R' is consistent with R (a cheap check cons) and that R_open has context integrity w.r.t. R' and V's transformed paths S'. Definition 5.2 states the correctness condition via an operational-semantics rule.
- Concrete instance (§5.2.3, App F, CCS p.9-10, p.19-20): key-value grammars with **globally unique keys** (an LL(1) grammar assumption): R_open must be a substring of R that parses as one pair with the specified key. Redaction works similarly, replacing the redacted span with a dummy character.
- For HTTP GET redaction, extra checks are needed so a cheating prover cannot hide extra parameters: lengths must match and every redacted position must be a dummy or not a delimiter character (App E, CCS p.18).
- Claim 1 (correctness for unique-key grammars): the formal proof and pseudocode are deferred to "a full version" (CCS p.20). The extended version still defers it (Ext p.161).
- Scope limit: the authors focus on key-value formats such as JSON "in the current version" of DECO and give no construction for other grammar classes (CCS p.9, §5.2.3). They claim only in general terms (CCS p.2, §1.2) that the definitions and constructions carry over to other oracles.

### 4.6 Extensions (CCS p.16-17, App C)
- **TLS 1.3 (App C.1, CCS p.16; sketched at CCS p.7):** all handshake messages after ServerHello are encrypted; using the key-independence property of TLS 1.3 (ref [37]), P and V can reveal handshake-encryption keys to P without exposing the final session keys, so P decrypts the certificate locally. Handshake integrity holds because the Finished message uses a separate independent key. The 2PC circuit is said to need roughly 30 SHA-256 invocations, about 70k AND gates, and is described as comparable to the TLS 1.2 circuit (CCS p.16; see the caveat in §6 on this number). TLS 1.3 has no CBC-HMAC, so DECO runs in GCM mode only. **Not implemented**: the authors only conjecture similar performance (CCS p.11).
- **Query construction optional (C.2, CCS p.16):** when the response is bound to the query (a stock ticker in the URL), client-to-server keys can be revealed to P after the handshake so P queries without 2PC.
- **Multi-round sessions (C.3, CCS p.16):** extra 2PC tag checking and creation per round; P must commit to each received tag before opening it to prevent P forging MACs on invented server messages; V enforces increasing sequence numbers so P cannot create two client messages with the same number.
- **Proxy mode (C.4, CCS p.16-17):** V sits as a network proxy between P and S. After 3P-HS, P commits to her key share and V then reveals its share, so P holds the full session key and talks to S through V, who records the traffic. P later proves statements as usual. Needs no post-handshake 2PC, so it is cheap. The price is network assumptions: the proxy must reliably know it is talking to S; P must not be able to tamper with the proxy-S link; V relies on correct DNS and on the V-to-S network being safe from traffic injection such as BGP hijacks. Mitigations only proposed: geographically spread verifier nodes, deployed BGP anomaly detection, revocation of affected sessions. The authors state this variant "only withstands a weaker network adversary" (CCS p.17) and leave further exploration to future work. No formal proof is given for proxy mode.

### 4.7 Security theorem and proof status (CCS p.8 §4.3; p.17-18 App D)
- Theorem 4.1 (CCS p.8): assuming discrete log is hard in the 3P-HS group and the SHA-256 compression function f behaves as a random oracle, Prot_DECO UC-realizes F_Oracle in the (F_2PC, F_ZK)-hybrid world against a static malicious adversary **with abort**.
- The authors call the proof a "simulation-based proof (sketch)" (CCS p.8). App D (CCS p.17-18) gives a hybrid argument with a simulator for malicious P and one for malicious V, covering the CBC-HMAC protocol only.
- GCM: "like CBC-HMAC", no separate proof (CCS p.8). TLS 1.3, multi-round and proxy mode: described, not proved. Context-integrity Claim 1: proof deferred (CCS p.20).
- Reliance on idealised functionalities: the proof assumes secure 2PC and ZK as black boxes.

### 4.8 Numbers (CCS p.11-12, §7; same in Ext p.59-62)
Setup: two c5.2xlarge AWS nodes (8 vCPU, 16 GB). LAN: same region, different availability zones, about 1 ms RTT. WAN: Ohio and Oregon, about 67 ms RTT. Bandwidth about 1 Gbps. 50 samples; standard error of the mean in parentheses. About 4,700 lines of C++; Relic for Paillier; EMP toolkit with a maliciously secure 2PC (ref [75]); integrated with mbedTLS; ZK proofs with libsnark using the proof system of ref [18] (the USENIX Security 2014 von-Neumann-architecture SNARK paper; the paper does not give a pairing curve or name the variant).

Table 1, run time in ms (online / offline); the MPC offline phase is input- and target-independent so it can run before the session (CCS p.11):

| Protocol | TLS versions | LAN online | LAN offline | WAN online | WAN offline |
|---|---|---|---|---|---|
| 3P-HS | 1.2 only | 368.5 (0.6) | 1668 (4) | 2850 (20) | 10290 (10) |
| 2PC-HMAC | 1.2 only | 133.8 (0.5) | 164.9 (0.4) | 2520 (20) | 3191 (8) |
| 2PC-GCM 256 B | 1.2 and 1.3 | 36.65 (0.02) | 392 (8) | 1208.5 (0.2) | 12010 (70) |
| 2PC-GCM 512 B | 1.2 and 1.3 | 53.0 (0.5) | 610 (10) | 2345 (1) | 12520 (70) |
| 2PC-GCM 1 KB | 1.2 and 1.3 | 101.9 (0.5) | 830 (20) | 4567 (4) | 14300 (200) |
| 2PC-GCM 2 KB | 1.2 and 1.3 | 204.7 (0.9) | 1480 (30) | 9093.5 (0.9) | 18500 (200) |

- 2PC-HMAC cost is one SHA-2 evaluation in 2PC, about 0.13 s per record on LAN regardless of record size; GCM cost grows with query length; WAN is dominated by round-trip latency (CCS p.11).
- Table 2, ZK proof generation for the three applications (CCS p.11-12): prover time 12.97 s (binary option), 3.67 s (age proof), 12.68 s (price discrimination); verifier time 0.01 s, 0.01 s, 0.05 s; proof size 861 B, 574 B, 1722 B; constraints 617k, 164k, 535k; peak memory 1.78 GB, 0.69 GB, 0.92 GB. A libsnark proof is a constant 287 B and each application uses several proofs to cap memory, so the sizes are multiples of 287 B (CCS p.12). The 287 B and "multiples" are the paper's statements; the factors 3, 2, 6 are my arithmetic (861/287, 574/287, 1722/287).
- End to end for the binary option on LAN: about 13.77 s (0.50 s unforgeable commitments + 0.30 s first parsing stage + 12.97 s ZK). On WAN the MPC part takes 5.37 s, giving 18.64 s total (CCS p.12, §7.3). Check by arithmetic: 368.5 + 133.8 ms is about 0.50 s, and 2.85 s + 2.52 s is 5.37 s, consistent with Table 1.
- Introduction quotes the headline figures: WAN online 2.85 s for 3P-HS and 2.52 s for 2PC query execution; 3 to 13 s of proving across applications (CCS p.2).
- Chosen ZK system trade-off: libsnark gives constant-size, fast-to-verify proofs but needs a per-circuit trusted setup; Bulletproofs would avoid setup but have large proofs and slow verification (CCS p.11).
- **No on-chain gas figures, no EVM verifier, and no proof for a contract to check appear anywhere in the paper** (searched both versions for gas; none). Verification times are native libsnark times.

### 4.9 Applications (CCS p.10-11 §6; App E CCS p.18-19)
- Confidential binary option (Mixicle-style, ref [48]): the winner acts as P, the oracle as V. The oracle learns neither asset nor threshold; P proves price satisfies the hidden threshold with commitments, and the oracle returns a signature over the contract ID that the contract verifies (Sig(sk_O, ID_SC), CCS p.10). Uses CBC-HMAC with redaction of a whole 408-byte record.
- Age proof from a university demographic page: AES-GCM plus two-stage parsing with unique HTML keys; proves age over 18 without revealing birth date (CCS p.10-11; App E).
- Price discrimination evidence from an order-invoice page: AES-GCM, Reveal mode, 24 AES blocks of order detail plus request URL revealed; uniqueness of the "Order Total" marker in the whole response guarantees context (App E, CCS p.18-19).

### 4.10 Legal and compliance (CCS p.12 §8)
Users could already fetch their data, but DECO makes export with integrity proofs possible without the site's approval or awareness. Both users and oracles bear legal responsibility. The authors read recent US case law (CFAA) as moving away from criminalising scraping and terms-of-service violations, leaving civil risk (click-wrap). Compliance with a given site's terms is site- and application-specific. They expect reputable oracles to publish menus of attestations and permitted websites.

### 4.11 Related-work statements about other approaches (as the paper states them)
- **TLSNotary** (ref [7], used by Provable [10]): lets a third-party auditor attest to a TLS connection between server and client but, per the paper, relies on deprecated TLS versions (1.1 or lower) and offers no privacy from the oracle (CCS p.1, p.12).
- **Town Crier** (ref [78]): oracle using TEEs such as Intel SGX for publicly verifiable evidence of TLS sessions and private computation on session data. Efficient and flexible but relies on TEEs, which some users may reject given reported attacks such as Foreshadow (ref [24]) (CCS p.12). If one TEE breaks, session content including credentials can leak; several TEEs improve integrity but not privacy (CCS p.3). For a similar application Town Crier takes about 0.6 s, roughly 20x faster than DECO's 13.77 s, "but with added trust assumptions" (CCS p.12, §7.3).
- **TLS-N** (ref [65]): TLS 1.3 extension where the server signs the session and chunk-level redaction is supported; needs server-side change, so adoption cost is high and only helps where admins cooperate (CCS p.1, p.12). The authors say it uses a weaker adversarial model and does not address context integrity (CCS p.12).
- Prediction-market oracles (refs [12] Astraea, [62] Augur) are mentioned as an earlier route that DECO goes beyond by allowing proofs on arbitrary predicates (CCS p.3).
- These comparisons date from 2019-2020. They say nothing about later TLSNotary versions (MPC-TLS or proxy-based) or any zkVM-based wrapping. Do not treat them as a statement about current TLSNotary.

### 4.12 Limitations the authors acknowledge or leave open
- No server cooperation means no server consent; legal exposure moves to users and oracles (§8).
- TLS 1.3 support is design only, not implemented (CCS p.11).
- Only key-value grammars with unique keys; HTML and JSON only; unambiguous grammar required (CCS p.9).
- Proof is a sketch; Claim 1 proof deferred to a "full version" and still absent in the 2024 extended text (Ext p.161).
- Proxy mode needs extra network assumptions and "weaker network adversary" (CCS p.17); countermeasures only suggested.
- ZK back end needs a per-circuit trusted setup (CCS p.11).
- WAN runs are slow because of MPC round trips; authors argue use will be periodic (CCS p.11-12).
- Data correctness beyond "the server said it" is out of scope; multi-source redundancy is suggested (CCS p.12).
- One-round sessions are the main case; multi-round is an extension without implementation or proof (CCS p.7, p.16).

### 4.13 What differs between the extended and the CCS version
- Banner: "The extended version. Updated on August 2, 2024" (Ext p.1).
- Adds **§10 Conclusion** (Ext p.64-65), which the CCS version lacks. It restates the claim of a privacy-preserving decentralized oracle for modern TLS with no trusted hardware or server changes, introduces no new technical content.
- Section structure, tables, numbers (Table 1, Table 2, 13.77 s, 18.64 s), Theorem 4.1, App A-F headings match the CCS version, as far as I could compare (see §2). I found no new theorem, proof, parameter set, or TLS 1.3 implementation in the extended text.
- Print artefacts: figure boxes blank (see §2); reference URLs expanded; some sentences duplicated by HTML conversion.

## 5. Relevance to Popper

Kinds: core | wrapper | client | docs | phase2. Everything after "Popper inference" is mine.

| # | Target | What the source says (ref) | Popper inference | Kind |
|---|---|---|---|---|
| 1 | SPEC 3.4 Phase 2 zkTLS falsifier: who the on-chain `isFalsified` trusts | Contract cannot be V; it must rely on oracle nodes; contract checks a signature from the oracle (CCS p.3, p.10). Multi-oracle majority suggested (CCS p.4) | The ZK proof and transcript alone are not shown to be convincing to a non-participant: soundness rests on V contributing fresh key material live (CCS p.5, p.17). So the on-chain artefact would be a notary or committee signature, with verification by `ecrecover`-style checks. The paper never says the proof is publicly verifiable; this is my reading, and the term "designated verifier" is mine | phase2 |
| 2 | Immutable zero-admin core vs notary key set (SPEC 5.3, D13, D20) | Oracles are trusted for integrity (CCS p.4) | Any zkTLS falsifier hard-codes or references a notary key set. A claimant-chosen or claimant-controlled notary is "unfalsifiable theater" (SPEC 5.3). Immutable key sets cannot rotate on key loss. The key set and the server identity, query template, statement and grammar must fit in `claimParams` (<= 2048 B, D20) | phase2 / client |
| 3 | Interactivity: retroactive proofs | P must commit before V reveals its key share (CCS p.5). Session needs live 3P-HS (0.37 s LAN, 2.85 s WAN online) | A Hunter cannot turn an old recorded session into a proof; a live notary must be present when the Hunter probes. Plan Hunter tooling and wrapper "probing services" around this. Offline MPC cost (up to 10.3 s WAN for 3P-HS) is preparation time, not on-chain | phase2 / docs |
| 4 | Proxy mode vs SPEC's "TLSNotary Proxy Mode" | DECO's own proxy variant is cheap but needs correct DNS and an injection-safe V-to-S path, vulnerable to BGP-style attacks; weaker network adversary; no formal proof (CCS p.16-17) | The same class of assumption applies to any proxy-style zkTLS: a Hunter who can steer the notary's route to a fake server can forge a "vendor said X" proof. The paper is silent on TLSNotary's current proxy mode, so SPEC's 1.6-4 s figure cannot be checked here | phase2 |
| 5 | Replay and freshness (D3, D8, SPEC 5.1) | F_Oracle has no notion of time. The paper never discusses timestamps or expiry (text search of both versions found no hits for timestamp, replay or expire); "fresh" appears only for MAC keys, server nonces and new messages in the multi-round extension (CCS p.5, p.16, p.17). The binary-option oracle signs the contract ID, which binds the attestation to one contract (CCS p.10) | An attestation must include a notary timestamp and a challenge nonce, and be bound to chain id, registry, bondId and Hunter, mirroring D8's commitment domain separation. "Valid at what time" is application-level; the claim must carry its own recency rule | phase2 (D8 stays core) |
| 6 | SPEC 5.6 soundness bugs | Proof is a sketch for TLS 1.2 CBC-HMAC only; GCM, TLS 1.3, proxy, multi-round unproved; per-circuit trusted setup in libsnark; Claim 1 proof deferred (CCS p.8, p.11, p.17, p.20) | A zkTLS adapter inherits both cryptographic and implementation risk. Trusted-setup holders could forge falsifications against every bond using that verifier. Apply 5.6 mitigations: pinned verification-key hashes, multi-notary or multi-proof redundancy, exposure caps proportional to verifier maturity | phase2 / client |
| 7 | Gas and verification cost | No gas figures. Native proof verification 0.01-0.05 s, proof 287 B per libsnark proof (CCS p.11-12) | Cannot derive EVM cost from this paper. SPEC's "about 300k gas" for vlayer-style compression is not supported by this source. A signature-based check is far cheaper than any SNARK pairing check, but I have no number from the paper | phase2 / docs |
| 8 | "Physical chain of custody" gap | F_Oracle takes the server's reply as ground truth (CCS p.4). All demos are digital records (stock API, university page, order invoice, CCS p.10-11). Nothing on physical goods | A TLS attestation shows a lab's server returned a report, not that the sample was an untampered unit of the committed batch. DECO does not close this and does not claim to. Needs sealed-chain-of-custody or an intersubjective challenge layer, outside this source | phase2 / docs |
| 9 | Existential-claim fit | Authenticates that this server returned this content to this client (CCS p.2, p.4) | Falsification is existential (one counterexample suffices). A recorded server statement that contradicts a bonded claim is exactly what such an attestation can show. Universal or negative claims ("never serves X") are falsified only by a counterexample the Hunter can reach in time | phase2 / docs |
| 10 | Context-bound falsification predicates | Context integrity needs an agreed grammar, permissible paths and a unique key (CCS p.9-10; reflection attack, CCS p.5) | Claim authors must specify key, path and grammar in `claimParams`, or a Hunter can quote an echoed or user-controllable string out of context. Prefer endpoints whose fields are unique and not user-reflected | phase2 / docs |
| 11 | Notary censorship and liveness | Theorem is "with abort" (CCS p.8); oracles can deny requests (CCS p.12) | A single notary can stall or refuse a Hunter. Mitigate with several independent notaries, N-of-M acceptance, or Hunt-Pool-run notaries (SPEC 6 wrappers). Notary collusion with the claimant is a live threat (see row 12) | wrapper / phase2 |
| 12 | Bond depth vs notary-collusion cost | Security is analysed only against corrupt P or corrupt V, not both (CCS p.4) | A notary plus Hunter could forge a falsification and slash an honest claimant; a notary plus claimant could censor. The committee's economic security must exceed the bond it guards. Pure inference; no support or contradiction in the paper | phase2 / docs |
| 13 | Hunter privacy needs | DECO hides the prover's secrets (passwords, API keys) from the verifier (CCS p.4, p.10) | For public endpoints the privacy machinery is unnecessary and a simpler notarised transcript would do. For logged-in sources such as exchange dashboards (SPEC 3.4) credential hiding matters, since the notary would otherwise see the Hunter's secrets | phase2 |
| 14 | Legal exposure of Hunters and notaries | Export without site consent; CFAA and terms-of-service discussion (CCS p.12, §8) | Docs and client copy must not imply legal safety for scraping vendor endpoints; notaries can gate requests | docs / client |
| 15 | Phase 1 core independence | Nothing in DECO touches the vault, fees, commit-reveal or SCD | No core change is implied. The core's strict-ABI `staticcall` (D13) and `extcodehash` pinning (D13) are the right shape for later adapters | core (no change) |

## 6. Caveats and claims to treat with caution

- **SPEC does not cite DECO.** A search of `docs/SPEC.md`, the core design doc and `NOTES.md` found no mention of DECO. SPEC 3.4's Phase-2 numbers (TLSNotary Proxy Mode 1.6-4 s in April 2026; vlayer-style RISC Zero compression at about 300k gas) are **not supported by this paper**, which predates them and contains no gas data. Source them from their own primary documents.
- **The owner's literature note about this paper** (request text, risk item 3: zkTLS proves a lab issued a failing report) is half supported. DECO supports the claim that the server issued this content. DECO says nothing about physical samples, EigenLayer-style slashing or sealed chain of custody; those ideas are not in this source.
- "Decentralized" in DECO means decentralised from the *server* (no server cooperation). It does not mean the data consumer is trust-minimised; the consumer still trusts one or more oracle nodes (CCS p.3-4). Do not describe it as trustless on-chain verification.
- The headline claim of being the first oracle scheme for TLS 1.2 and 1.3 without trusted hardware or server changes (CCS p.2): TLS 1.3 is a design sketch, not implemented (CCS p.11) and lacks a proof.
- AND-gate figures look inconsistent as printed: the TLS 1.2 handshake circuit is 779,213 AND gates (CCS p.7) while the TLS 1.3 circuit is given as about 70k and called comparable (CCS p.16). That is about 11 times smaller, not comparable, by the paper's own numbers; possibly a typo. Do not cite the 70k figure without checking against the authors' later versions.
- Performance numbers come from 2020 AWS c5.2xlarge nodes and libsnark with a hand-optimised C++ stack; they are not comparable to zkVM or modern MPC-TLS benchmarks.
- Security guarantees assume an honest S. A server that is malicious or changes content per client is outside F_Oracle (CCS p.4). For Popper the vendor is typically both claimant and server, so what it serves is evidence against it, but a vendor could also serve targeted content to a colluding "Hunter" (self-slashing, SPEC 5.2). That second point is my inference.
- Theorem 4.1 is stated for static corruption with abort, assuming ideal 2PC and ZK, discrete-log hardness, and a random-oracle model for the SHA-256 compression function (CCS p.8). It is a sketch; no mechanised check was done.
- The extended version is an HTML print and may differ from the arXiv PDF in layout. I could not verify the original arXiv PDF.
- Direct quotes used above are three short phrases (CCS p.4 twice, CCS p.17 once); all other text is paraphrase.

## 7. Unverified

- Whether any appendix of the extended version (Ext p.75-145, mostly blank frames) holds content beyond the CCS appendices. I relied on the text-layer comparison and the A-F headings.
- The exact proof system and pairing curve behind libsnark proofs here (paper cites only ref [18]); therefore whether an EVM precompile could verify them.
- The 287 B proof size applies to the construction used in 2020; not checked against current libsnark or Groth16 sizes.
- Anything about current TLSNotary, vlayer, RISC Zero, SP1, Town Crier successors, or EigenLayer. None of these is in the paper.
- Whether later DECO follow-up work, commercial deployments or Chainlink products implement DECO as described. The paper's conflict note (CCS p.12) is the only business link stated.
- Whether the arXiv listing is under a licence that permits reuse of figures.
- The 70k versus 779,213 AND-gate discrepancy: whether a typo (see §6).

## 8. Follow-ups

Titles as printed in the paper's reference list (CCS p.13-14); I have not read these.
- Fan Zhang, Ethan Cecchetti, Kyle Croman, Ari Juels, Elaine Shi, "Town Crier: An authenticated data feed for smart contracts" (ACM CCS 2016), ref [78]. TEE-based baseline the paper compares against.
- Hubert Ritzdorf, Karl Wust, Arthur Gervais, Guillaume Felley, Srdjan Capkun, "TLS-N: Non-repudiation over TLS Enabling Ubiquitous Content Signing" (NDSS 2018), ref [65]. Server-side signing alternative.
- Steve Ellis, Ari Juels, Sergey Nazarov, "ChainLink: A Decentralized Oracle Network" (2017 whitepaper), ref [39]. The multi-oracle model the paper assumes for contracts.
- Ari Juels, Lorenz Breidenbach, Alex Coventry, Sergey Nazarov, Steve Ellis, "Mixicles: Private Decentralized Finance Made Simple" (Chainlink whitepaper), ref [48].
- Benjamin Dowling, Marc Fischlin, Felix Gunther, Douglas Stebila, "A Cryptographic Analysis of the TLS 1.3 Handshake Protocol Candidates" (ACM CCS 2015), ref [37]. Key independence used for TLS 1.3 support.
- Paul Grubbs, Jiahui Lu, Thomas Ristenpart, "Message Franking via Committing Authenticated Encryption" (CRYPTO 2017), ref [42]. Why GCM needs key-share commitment.
- Jo Van Bulck et al., "Foreshadow: Extracting the Keys to the Intel SGX Kingdom with Transient Out-of-Order Execution" (USENIX Security 2018), ref [24]. TEE attack the paper cites.
- Yixin Sun et al., "RAPTOR: Routing Attacks on Privacy in Tor" (USENIX Security 2015), ref [71]. BGP hijack risk for proxy-mode assumptions.
- Deepak Maram et al., "CanDID: Can-Do Decentralized Identity with Legacy Compatibility, Sybil-Resistance, and Accountability" (ePrint 2020/934), ref [53]. A system that uses this style of oracle and the paper's suggested session-revocation idea.
- John Adler et al., "Astraea: A Decentralized Blockchain Oracle" (2018), ref [12], and Jack Peterson, Joseph Krug, "Augur: a decentralized, open-source platform for prediction markets" (arXiv:1501.01042), ref [62]. Prediction-market-style oracles, relevant to Popper's skeptic and Hunt-Pool wrappers.
- Not in this paper, to be sourced separately: primary TLSNotary documentation or release notes for the proxy-mode performance claim in SPEC 3.4, and a primary source for the vlayer compression gas figure. Titles unknown to me; I will not guess them.
- Ask the owner to re-supply the extended PDF as the original arXiv PDF if blank figures matter, or use the CCS version for Figures 1, 4, 6-9.
