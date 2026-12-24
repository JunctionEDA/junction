/*
 * KiRouter - a push-and-(sometimes-)shove PCB router
 *
 * Copyright (C) 2013-2017 CERN
 * Copyright The KiCad Developers, see AUTHORS.txt for contributors.
 *
 * @author Tomasz Wlostowski <tomasz.wlostowski@cern.ch>
 *
 * This program is free software: you can redistribute it and/or modify it
 * under the terms of the GNU General Public License as published by the
 * Free Software Foundation, either version 3 of the License, or (at your
 * option) any later version.
 *
 * This program is distributed in the hope that it will be useful, but
 * WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the GNU
 * General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 */

#ifndef PNS_ITEM_H
#define PNS_ITEM_H

#include <cstdint>
#include <map>
#include <memory>
#include <unordered_map>
#include <set>
#include <unordered_set>
#include <math/vector2d.h>

#include <geometry/shape.h>
#include <geometry/shape_line_chain.h>

#include "pns_layerset.h"

class BOARD_ITEM;

namespace PNS {

class NODE;

enum LineMarker {
    MK_HEAD         = ( 1 << 0 ),
    MK_VIOLATION    = ( 1 << 3 ),
    MK_LOCKED       = ( 1 << 4 ),
    MK_DP_COUPLED   = ( 1 << 5 )
};


class ITEM;
class HOLE;
struct COLLISION_SEARCH_CONTEXT;

// An opaque net identifier.  The internal workings are owned by the ROUTER_IFACE.
typedef void* NET_HANDLE;

class ITEM_OWNER {
public:
    virtual ~ITEM_OWNER() {};
};

class OWNABLE_ITEM
{
public:
    OWNABLE_ITEM() :
        m_owner( nullptr )
    {}

    /**
     * Return the owner of this item, or NULL if there's none.
     */
    const ITEM_OWNER* Owner() const { return m_owner; }

    /**
     * Set the node that owns this item. An item can belong to a single NODE or be unowned.
     */
    void SetOwner( const ITEM_OWNER* aOwner ) { m_owner = aOwner; }

    /**
     * @return true if the item is owned by the node aNode.
     */
    bool BelongsTo( const ITEM_OWNER* aNode ) const
    {
        return m_owner == aNode;
    }

protected:
    const ITEM_OWNER *m_owner;
};

/**
 * Base class for PNS router board items.
 *
 * Implements the shared properties of all PCB items  net, spanned layers, geometric shape and
 * reference to owning model.
 */
/// A number of its own for every item made, also for a copy; an assignment keeps the target's.
struct ITEM_SERIAL
{
    ITEM_SERIAL() : m_value( next() ) {}
    ITEM_SERIAL( const ITEM_SERIAL& ) : m_value( next() ) {}
    ITEM_SERIAL& operator=( const ITEM_SERIAL& ) { return *this; }

    static uint64_t next();

    uint64_t m_value;
};

class ITEM : public OWNABLE_ITEM, public ITEM_OWNER
{
public:
    /// Supported item types
    enum PnsKind
    {
        INVALID_T   =    0,
        SOLID_T     =    1,
        LINE_T      =    2,
        JOINT_T     =    4,
        SEGMENT_T   =    8,
        ARC_T       =   16,
        VIA_T       =   32,
        DIFF_PAIR_T =   64,
        HOLE_T      =   128,
        ANY_T       =   0xffff,
        LINKED_ITEM_MASK_T = SOLID_T | SEGMENT_T | ARC_T | VIA_T | HOLE_T
    };

    ITEM( PnsKind aKind )
    {
        m_net = nullptr;
        m_movable = true;
        m_kind = aKind;
        m_parent = nullptr;
        m_sourceItem = nullptr;
        m_owner = nullptr;
        m_marker = 0;
        m_rank = -1;
        m_routable = true;
        m_isVirtual = false;
        m_isFreePad = false;
        m_isCompoundShapePrimitive = false;
    }

    ITEM( const ITEM& aOther )
    {
        m_layers = aOther.m_layers;
        m_net = aOther.m_net;
        m_movable = aOther.m_movable;
        m_kind = aOther.m_kind;
        m_parent = aOther.m_parent;
        m_sourceItem = aOther.m_sourceItem;
        m_owner = nullptr;
        m_marker = aOther.m_marker;
        m_rank = aOther.m_rank;
        m_routable = aOther.m_routable;
        m_isVirtual = aOther.m_isVirtual;
        m_isFreePad = aOther.m_isFreePad;
        m_isCompoundShapePrimitive = aOther.m_isCompoundShapePrimitive;
    }

    virtual ~ITEM();

    /**
     * The order the router's items were made in.  Sets of items are kept and walked in this
     * order, never by address: the same input then routes the same on every run and machine.
     */
    uint64_t Serial() const { return m_serial.m_value; }

    /**
     * Return a deep copy of the item.
     */
    virtual ITEM* Clone() const = 0;

    /*
     * Returns a convex polygon "hull" of a the item, that is used as the walk-around path.
     *
     * @param aClearance defines how far from the body of the item the hull should be,
     * @param aWalkaroundThickness is the width of the line that walks around this hull.
     * @param aLayer is the layer to build a hull for (the item may have different shapes on each
     *               layer).  If aLayer is -1, the hull will be a merged hull from all layers.
     */
    virtual const SHAPE_LINE_CHAIN Hull( int aClearance = 0, int aWalkaroundThickness = 0,
                                         int aLayer = -1 ) const
    {
        return SHAPE_LINE_CHAIN();
    }

    /**
     * Return the type (kind) of the item.
     */
    PnsKind Kind() const
    {
        return m_kind;
    }

    /**
     * @return true if the item's type matches the mask \a aKindMask.
     */
    bool OfKind( int aKindMask ) const
    {
        return ( aKindMask & m_kind ) != 0;
    }

    /**
     * @return the kind of the item, as string
     */
    std::string KindStr() const;

    void SetParent( BOARD_ITEM* aParent )
    {
        m_parent = aParent;

        if( m_parent )
            m_sourceItem = m_parent;
    }

    BOARD_ITEM* Parent() const { return m_parent; }

    void SetSourceItem( BOARD_ITEM* aSourceItem ) { m_sourceItem = aSourceItem; }
    BOARD_ITEM* GetSourceItem() const { return m_sourceItem; }

    /**
     * @return the BOARD_ITEM, even if it's not the direct parent.
     */
    virtual BOARD_ITEM* BoardItem() const { return m_parent; }

    void SetNet( NET_HANDLE aNet ) { m_net = aNet; }
    virtual NET_HANDLE Net() const { return m_net;  }

    const PNS_LAYER_RANGE& Layers() const { return m_layers; }
    void SetLayers( const PNS_LAYER_RANGE& aLayers ) { m_layers = aLayers; }

    void SetLayer( int aLayer ) { m_layers = PNS_LAYER_RANGE( aLayer, aLayer ); }
    virtual int Layer() const { return Layers().Start(); }

    /**
     * Return true if the set of layers spanned by aOther overlaps our layers.
     */
    bool LayersOverlap( const ITEM* aOther ) const
    {
        return Layers().Overlaps( aOther->Layers() );
    }

    /**
     * Check for a collision (clearance violation) with between us and item \a aOther.
     *
     * Collision checking takes all PCB stuff into account (layers, nets, DRC rules).
     * Optionally returns a minimum translation vector for force propagation algorithm.
     *
     * @param aHead is the item to test for collision.
     * @param aNode is the item to check for collision against.
     * @param aLayer is the layer to check for collision against.
     * @param aCtx is the  collision search context.
     *
     * @return true, if a collision was found.
     */
    bool Collide( const ITEM* aHead, const NODE* aNode, int aLayer,
                  COLLISION_SEARCH_CONTEXT* aCtx = nullptr ) const;

    /**
     * Return the geometrical shape of the item. Used for collision detection and spatial indexing.
     * @param aLayer is the layer to query shape for (items may have different shapes on different layers)
     */
    virtual const SHAPE* Shape( int aLayer ) const
    {
        return nullptr;
    }

    /**
     * Return a list of layers that have unique (potentially different) shapes
     */
    virtual std::vector<int> UniqueShapeLayers() const { return { -1 }; }

    virtual bool HasUniqueShapeLayers() const { return false; }

    /**
     * Returns the set of layers on which either this or the other item can have a unique shape.
     * Use this to loop over layers when hit-testing objects that can have different shapes on
     * each layer (currently only VIA)
     */
    std::set<int> RelevantShapeLayers( const ITEM* aOther ) const;

    virtual void Mark( int aMarker ) const { m_marker = aMarker; }
    virtual void Unmark( int aMarker = -1 ) const { m_marker &= ~aMarker; }
    virtual int Marker() const { return m_marker; }

    virtual void SetRank( int aRank ) { m_rank = aRank; }
    virtual int Rank() const { return m_rank; }

    virtual VECTOR2I Anchor( int n ) const
    {
        return VECTOR2I();
    }

    virtual int AnchorCount() const
    {
        return 0;
    }

    bool IsLocked() const
    {
        return Marker() & MK_LOCKED;
    }

    void SetRoutable( bool aRoutable ) { m_routable = aRoutable; }
    bool IsRoutable() const { return m_routable; }

    void SetIsFreePad( bool aIsFreePad = true ) { m_isFreePad = aIsFreePad; }

    bool IsFreePad() const
    {
        return m_isFreePad || ( ParentPadVia() && ParentPadVia()->m_isFreePad );
    }

    virtual ITEM* ParentPadVia() const { return nullptr; }

    bool IsVirtual() const
    {
        return m_isVirtual;
    }

    void SetIsCompoundShapePrimitive() { m_isCompoundShapePrimitive = true; }
    bool IsCompoundShapePrimitive() const { return m_isCompoundShapePrimitive; }

    virtual bool HasHole() const { return false; }
    virtual HOLE *Hole() const { return nullptr; }
    virtual void SetHole( HOLE* aHole ) {};

    virtual const std::string Format() const;

    virtual const NODE* OwningNode() const;

private:
    bool collideSimple( const ITEM* aHead, const NODE* aNode, int aLayer,
                        COLLISION_SEARCH_CONTEXT* aCtx ) const;

protected:
    PnsKind         m_kind;
    BOARD_ITEM*     m_parent;       // The parent BOARD_ITEM, used when there is a 1:1 map
                                    //   between the PNS::ITEM and the BOARD_ITEM.
    BOARD_ITEM*     m_sourceItem;   // The progenitor BOARD_ITEM for when there is NOT a 1:1 map.
                                    //   For instance, dragging a track might produce multiple
                                    //   segments, none of which can be directly mapped to the
                                    //   track.
    PNS_LAYER_RANGE m_layers;

    bool            m_movable;
    NET_HANDLE      m_net;
    mutable int     m_marker;
    int             m_rank;
    ITEM_SERIAL     m_serial;
    bool            m_routable;
    bool            m_isVirtual;
    bool            m_isFreePad;
    bool            m_isCompoundShapePrimitive;
};

/// Items in the order they were made (for sets of items that are all alive).
struct ITEM_SERIAL_LESS
{
    bool operator()( const ITEM* aA, const ITEM* aB ) const { return aA->Serial() < aB->Serial(); }
};

typedef std::set<ITEM*, ITEM_SERIAL_LESS> ITEMS_IN_ORDER;

/**
 * A set of items walked in the order they were made (ITEM::Serial), not by address or hash.
 * An item is only looked at when it goes in, so one that was freed since can still be taken
 * out or asked for, as with a set of plain pointers.
 */
template<typename T>
class ORDERED_ITEM_SET
{
public:
    class const_iterator
    {
    public:
        using inner = typename std::map<uint64_t, T*>::const_iterator;
        using iterator_category = std::forward_iterator_tag;
        using value_type = T*;
        using difference_type = std::ptrdiff_t;
        using pointer = T* const*;
        using reference = T* const&;

        const_iterator() = default;
        const_iterator( inner aIt ) : m_it( aIt ) {}

        reference       operator*() const { return m_it->second; }
        const_iterator& operator++() { ++m_it; return *this; }
        const_iterator  operator++( int ) { const_iterator rv = *this; ++m_it; return rv; }
        bool            operator==( const const_iterator& aOther ) const { return m_it == aOther.m_it; }
        bool            operator!=( const const_iterator& aOther ) const { return m_it != aOther.m_it; }

    private:
        inner m_it;
    };

    using iterator = const_iterator;

    std::pair<iterator, bool> insert( T* aItem )
    {
        auto found = m_serials.find( aItem );

        if( found != m_serials.end() )
            return { iterator( m_ordered.find( found->second ) ), false };

        uint64_t serial = aItem->Serial();

        m_serials.emplace( aItem, serial );
        return { iterator( m_ordered.emplace( serial, aItem ).first ), true };
    }

    size_t erase( T* aItem )
    {
        auto found = m_serials.find( aItem );

        if( found == m_serials.end() )
            return 0;

        m_ordered.erase( found->second );
        m_serials.erase( found );
        return 1;
    }

    iterator find( T* aItem ) const
    {
        auto found = m_serials.find( aItem );
        return found == m_serials.end() ? end() : iterator( m_ordered.find( found->second ) );
    }

    size_t   count( T* aItem ) const { return m_serials.count( aItem ); }
    size_t   size() const { return m_ordered.size(); }
    bool     empty() const { return m_ordered.empty(); }
    iterator begin() const { return iterator( m_ordered.begin() ); }
    iterator end() const { return iterator( m_ordered.end() ); }

    void clear()
    {
        m_ordered.clear();
        m_serials.clear();
    }

private:
    std::unordered_map<T*, uint64_t> m_serials;
    std::map<uint64_t, T*>           m_ordered;
};

template<typename T, typename S>
std::unique_ptr<T> ItemCast( std::unique_ptr<S> aPtr )
{
    static_assert( std::is_base_of<ITEM, S>::value, "Need to be handed a ITEM!" );
    static_assert( std::is_base_of<ITEM, T>::value, "Need to cast to an ITEM!" );
    return std::unique_ptr<T>( static_cast<T*>( aPtr.release() ) );
}

template<typename T>
std::unique_ptr< typename std::remove_const<T>::type > Clone( const T& aItem )
{
    static_assert( std::is_base_of<ITEM, T>::value, "Need to be handed an ITEM!" );
    return std::unique_ptr<typename std::remove_const<T>::type>( aItem.Clone() );
}

}

#endif    // PNS_ITEM_H
